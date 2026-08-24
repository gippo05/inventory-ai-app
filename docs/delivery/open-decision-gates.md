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
