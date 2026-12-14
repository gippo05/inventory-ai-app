## DG-001 Product media validation
Accepted formats, max size, resize/compression, secondary-image UI.

## DG-002 SKU/barcode behavior
Manual SKU vs generated fallback; barcode V1 vs deferred.

**Locked marketplace mapping direction:** seller SKU may generate high-confidence mapping suggestions, but permanent mapping uses provider-issued IDs + MarketplaceConnection.

## DG-003 Physical/wholesale payment methods
**Resolved/Approved on 2026-08-25 by the architecture owner.** V1 PaymentMethod represents how money was actually received. The initial vocabulary is:

- **CASH**
- **GCASH**
- **MAYA**
- **BANK_TRANSFER**
- **CARD**

PaymentTerms/SettlementMode represents when payment is expected:

- **PAY_NOW**
- **COD**
- **CREDIT_AR**

COD and CREDIT_AR are not PaymentMethods and must not create Payment records for money that has not been received. Deferred collection creates a later actual Payment using a supported PaymentMethod. Optional external/reference identifiers may be retained; provider API integrations and sensitive card data are not part of V1.

## DG-004 Refund approval credential policy
**Resolved/Approved on 2026-09-06 by the architecture owner.** Use the existing authenticated Owner/Manager session and persist durable requester/approver identities and timestamps. No refund PIN, second authentication system, or two-person requirement. Cashier may request but cannot approve/execute refunds or inspect/disposition Returns. Approval atomically creates the immutable actual Refund. See the Sprint 4 contract.

## DG-005 Analytics thresholds
Analysis windows, fast/slow thresholds, minimum samples.

## DG-006 Restock policy
Coverage days, forecast window, sparse/no-sales fallbacks.

## DG-007 Scheduled AI cadence
Daily, weekly, both, or on-demand only.

## DG-008 Marketplace app registration/access
For each provider, confirm approved app category, scopes, sandbox/test account, callback URLs, quotas, and production approval path before adapter implementation.

## DG-009 KMS/runtime implementation detail
Choose the concrete external KMS/key-management service and production runtime identity/federation mechanism. Architecture requirement (external key boundary) is frozen; vendor detail is implementation-time.

## DG-010 Exact-SKU auto-mapping UX
Decide whether exact unique seller-SKU matches are bulk-confirmable or always individually confirmed on first connection. **No fuzzy/name-only auto-map.**

## DG-011 Marketplace reconciliation cadence
Choose provider-specific scheduled backfill/reconciliation intervals based on quotas and webhook guarantees.

## DG-012 Frontend component implementation stack

**Resolved for Sprint 1 on 2026-08-20 — Option A approved:** React Aria Components for accessible interaction primitives, TanStack Table for enterprise tabular behavior, Recharts for future decision-supporting charts, and authored CSS for the frozen visual system. The choice does not make client-side visibility authoritative and does not require a chart where the current screen has no honest metric to visualize.

## DG-013 Business operating/base currency

**Resolved/Approved on 2026-08-25 by the architecture owner.** V1 authoritative Business operating currency is **PHP**. Internal acquisition cost, Retail/Technician prices, wholesale pricing, discounts, Order totals, OrderItem snapshots, Payments, outstanding balances, and later refunds use PHP.

Money remains currency-aware: bigint minor units, explicit ISO currency, exact arithmetic, no floating-point authoritative values, implicit rounding, FX, or conversion. The authoritative business/currency rule must be centralized; persistence details remain a Sprint 3 implementation design choice. Future multi-currency requires a separate approved architecture/product decision. Marketplace prices remain provider-owned/read-only and are never silently converted into internal Commerce amounts.

## DG-014 Technician Pricing

**Resolved/Approved on 2026-08-24 by the architecture owner.** V1 internal physical selling-price tiers initially include:

- **RETAIL** — the normal/default physical-store customer selling price;
- **TECHNICIAN** — a separately configured selling price intended for technicians/trade customers.

Catalog owns the current internal Product/Bundle selling-price definitions. Acquisition/capital/unit cost is not a selling-price tier. Technician is independently configured, is not derived from Retail by a fixed percentage, and is not a generic manual discount. Changes to Retail and Technician remain historically traceable.

Owner and Manager may see acquisition cost, Retail, and Technician prices and may manage approved Catalog pricing. Cashier may see Product name, SKU, image where available, Retail price, Technician price, On Hand, Reserved, Available, and Location label through a read-only operational projection. Cashier may not see acquisition cost, margin/profit, StockMovement audit/history, or StockReservation source/history/details, and may not mutate inventory.

During a permitted physical sale in Sprint 3, Cashier may explicitly select Retail or Technician without Manager approval merely for selecting Technician. The completed OrderItem snapshots the selected price tier, configured/applied tier base price, separate `manualDiscountPerUnit` if any, and final unit/line amount. Wholesale remains a separate Commerce channel/workflow; Technician is not automatically Wholesale. Marketplace listed prices remain provider-owned, observed/read-only, and separate from both internal tiers.

This amendment does not change Sprint 2 inventory semantics, add Technician customer/CRM requirements, or authorize pricing implementation in Sprint 2. DG-003 and DG-013 are separate resolved decisions for Sprint 3 Commerce design.

## DG-015 Channel Payment Terms and Credit Authority

**Resolved/Approved on 2026-08-25 by the architecture owner.** Payment terms are channel-scoped:

- **PHYSICAL_STORE:** `PAY_NOW` only. COD and CREDIT_AR are invalid. A completed physical sale must have outstanding amount `0`.
- **WHOLESALE:** `PAY_NOW`, `COD`, or `CREDIT_AR`. Wholesale may create an Order before final payment and/or physical fulfillment; deferred terms may have a legitimate outstanding balance.

Owner and Manager may authorize/use `CREDIT_AR`. Cashier may not create or complete a sale under `CREDIT_AR` and receives no generic credit permission. Cashier may continue ordinary permitted sales and record actual supported Payments. No credit limits, scoring, formal application, aging/collections subsystem, or separate approval workflow is introduced.

COD remains a deferred term for Wholesale only, is not a PaymentMethod, and creates no Payment before money is received. This decision does not introduce delivery/logistics management.

## DG-016 V1 Manual Discount Semantics

**Resolved/Approved on 2026-08-25 by the architecture owner.** Manual discounts are fixed PHP monetary amounts only, represented by currency-aware `Money` using bigint minor units and exact arithmetic. Percentage-based discount calculations are not supported in V1.

Manual discounts remain separate from Retail/Technician price-tier selection. This gate freezes only the discount value model; maximums, approval thresholds, proportional allocation, promotions, coupons, and automatic discount rules remain undecided and must not be invented.

## DG-017 Physical Sale Fulfillment Movement

**Resolved/Approved on 2026-08-25 by the architecture owner.** Add `SALE_FULFILLMENT` to the immutable StockMovement vocabulary for immediate/internal Physical Store sale handoff. `SALE_SHIPMENT` remains the stock-out vocabulary for previously reserved shipment/fulfillment workflows, including marketplace shipment where appropriate.

Physical Store immediate handoff creates `SALE_FULFILLMENT`; marketplace shipment creates `SALE_SHIPMENT`. Both are real physical stock-out events and require immutable StockMovement records. Reservation creation/release remains non-physical and creates no StockMovement. Sprint 2 inventory invariants and public capability boundaries are unchanged.

## DG-018 Payment Balance and Cash Tender Semantics

**Resolved/Approved on 2026-08-25 by the architecture owner.** The authoritative persisted payment facts are `Order.totalAmount` and actual recorded `Payment` records. `Payment.amount` means money applied to the Order, not raw cash handed to a Cashier. Derived facts are `paidAmount = sum of valid recorded Payments`, `outstandingAmount = Order.totalAmount - paidAmount`, and `paymentStatus` with `UNPAID`, `PARTIALLY_PAID`, and `PAID` states. These derived values must not become independent authoritative persisted sources.

An applied Payment must not create a negative outstanding balance. For cash, tendered amount and change amount are POS interaction/calculation facts only; V1 does not persist them or introduce cash-drawer, till-reconciliation, Accounting, overpayment, or store-credit functionality. Physical Store remains PAY_NOW-only with outstanding `0` at completion. Wholesale COD/CREDIT_AR may remain unpaid or partially paid, and later money received creates actual Payments.

## DG-019 Line-Level Manual Discount Scope

**Resolved/Approved on 2026-08-25 by the architecture owner.** V1 manual discounts are line-level, per-unit, fixed PHP Money values. For each authorized OrderItem: `finalUnitPrice = baseUnitPrice - manualDiscountPerUnit`; `lineTotal = finalUnitPrice * quantity`. The invariant is `0 <= manualDiscountPerUnit <= baseUnitPrice`. Owner and Manager may apply the discount; Cashier may not.

V1 has no percentage or arbitrary Order-level manual discount. Discount limits, approval thresholds, discount PIN, proportional allocation, coupons, and automatic promotions remain outside this decision. Technician remains a Catalog price tier, not a discount, and no additional rounding rule is required for the exact Money calculation.

## DG-020 Wholesale Pricing and Minimal Fulfillment Lifecycle

**Resolved/Approved on 2026-08-25 by the architecture owner.** Wholesale uses an explicitly negotiated per-unit PHP base price on each OrderItem. It does not automatically use Retail or Technician, and V1 does not add a persistent Wholesale Catalog price tier. Owner and Manager may create/manage Wholesale orders and negotiated pricing; Cashier may not create arbitrary negotiated-price Wholesale orders or receive a generic price-override capability.

The minimal authoritative Wholesale fulfillment states are `RESERVED`, `FULFILLED`, and `CANCELLED`. RESERVED creates an Order and reservation without reducing On Hand. FULFILLED consumes the existing reservation, reduces On Hand, and creates immutable `SALE_SHIPMENT`. CANCELLED is only for an unfulfilled reservation, releases it, leaves On Hand unchanged, and creates no physical stock-out movement. Payment and fulfillment remain orthogonal; deferred Wholesale may be unpaid or partially paid after creation/fulfillment, and later collection creates actual Payments. No new StockMovement vocabulary, logistics module, or Sprint 4 refund/return semantics is introduced.

## DG-021 Refund financial representation
**Resolved/Approved on 2026-09-06.** Immutable Order-linked actual Refund facts follow PENDING request approval, with no negative Payments or per-Payment allocation. Gross payment and outstanding semantics remain unchanged; refunded/net-paid/refundable are separate derived facts. See `docs/sprints/SPRINT-04-refunds-returns-inspection.md`.

## DG-022 ReturnItem lifecycle and mixed disposition
**Resolved/Approved on 2026-09-06.** Fixed quantity RECORDED -> RECEIVED -> INSPECTED, whole receipt, mixed sellable/unsellable quantities summing exactly to recorded quantity, serialized aggregate sold-quantity guard. Cashier may record/receive but not inspect. See the Sprint 4 contract.

## DG-023 Whole-Bundle historical Returns
**Resolved/Approved on 2026-09-06.** Whole historical Bundle units only, prospective POS snapshot capture authorized. Legacy evidence may reconstruct components only when immutable and unambiguous; otherwise positive sellable restock fails closed while Return, Refund and unsellable disposition remain possible. See the Sprint 4 contract.
