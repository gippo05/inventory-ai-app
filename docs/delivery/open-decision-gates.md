## DG-001 Product media validation
Accepted formats, max size, resize/compression, secondary-image UI.

## DG-002 SKU/barcode behavior
Manual SKU vs generated fallback; barcode V1 vs deferred.

**Locked marketplace mapping direction:** seller SKU may generate high-confidence mapping suggestions, but permanent mapping uses provider-issued IDs + MarketplaceConnection.

## DG-003 Physical/wholesale payment methods
Exact initial payment-method set.

## DG-004 Refund approval credential policy
PIN/auth method, hashing, failed attempts, cooldown; must resolve to real approver identity.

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

Before authoritative Sales implementation, decide whether Business requires one operating/base currency and where that configuration is owned. Sprint 1 monetary values retain explicit currency codes but do not add Business currency configuration, currency conversion, or FX behavior.

## DG-014 Technician Pricing

**Resolved/Approved on 2026-08-24 by the architecture owner.** V1 internal physical selling-price tiers initially include:

- **RETAIL** — the normal/default physical-store customer selling price;
- **TECHNICIAN** — a separately configured selling price intended for technicians/trade customers.

Catalog owns the current internal Product/Bundle selling-price definitions. Acquisition/capital/unit cost is not a selling-price tier. Technician is independently configured, is not derived from Retail by a fixed percentage, and is not a generic manual discount. Changes to Retail and Technician remain historically traceable.

Owner and Manager may see acquisition cost, Retail, and Technician prices and may manage approved Catalog pricing. Cashier may see Product name, SKU, image where available, Retail price, Technician price, On Hand, Reserved, Available, and Location label through a read-only operational projection. Cashier may not see acquisition cost, margin/profit, StockMovement audit/history, or StockReservation source/history/details, and may not mutate inventory.

During a permitted physical sale in Sprint 3, Cashier may explicitly select Retail or Technician without Manager approval merely for selecting Technician. The completed OrderItem snapshots the selected price tier, configured/applied tier base price, separate manual discount if any, and final unit/line amount. Wholesale remains a separate Commerce channel/workflow; Technician is not automatically Wholesale. Marketplace listed prices remain provider-owned, observed/read-only, and separate from both internal tiers.

This amendment does not change Sprint 2 inventory semantics, introduce a Business-wide base currency, add Technician customer/CRM requirements, or authorize pricing implementation in Sprint 2.
