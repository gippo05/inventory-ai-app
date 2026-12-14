# Intelligent Inventory & Commerce System - Freeze Manifest

Status: **FROZEN**  
Freeze date: **2026-08-20**  
Architecture authority: **Human architecture owner**

This manifest freezes the product, backend architecture, delivery baseline, and frontend UI/UX baseline for V1 implementation.

## Amendment history

- Approved post-freeze amendment: **2026-09-06 — DG-004 Refund Approval and DG-021/DG-022/DG-023 Sprint 4 financial, Return lifecycle, and historical Bundle semantics**. The binding implementation contract is `docs/sprints/SPRINT-04-refunds-returns-inspection.md`. Sprint 3 remains accepted/frozen; the amendment authorizes forward-compatible POS Bundle snapshots within Sprint 4.

- Original V1 baseline freeze: **2026-08-20**
- Approved post-freeze amendment: **2026-08-24 — DG-014 Technician Pricing**
- Approved post-freeze amendment: **2026-08-25 — DG-003 Payment Support + DG-013 PHP Operating Currency**
- Approved post-freeze amendment: **2026-08-25 — DG-015 Channel Payment Terms + Credit Authority, DG-016 Fixed-PHP Manual Discounts, DG-017 Physical Sale Fulfillment Movement**
- Approved post-freeze amendment: **2026-08-25 — DG-018 Payment Balance & Cash Tender Semantics, DG-019 Line-Level Manual Discount Scope, DG-020 Wholesale Pricing & Fulfillment Lifecycle**

DG-014 amends the frozen pricing policy only. It does not retroactively change the original 2026-08-20 baseline or authorize implementation in Sprint 2.

DG-003 and DG-013 resolve the remaining pre-Sprint-3 Commerce decision gates. They do not retroactively change the original 2026-08-20 baseline, alter Sprint 2 inventory semantics, or authorize Commerce implementation in this documentation amendment.

DG-015, DG-016, and DG-017 formally amend the Sprint 3 Commerce contract only. They preserve DG-003, DG-013, and DG-014, do not retroactively change the original 2026-08-20 baseline, and do not authorize Sprint 3 implementation.

DG-018, DG-019, and DG-020 formally amend the Sprint 3 Commerce design only. They preserve DG-003, DG-013, DG-014, DG-015, DG-016, and DG-017, do not retroactively change the original 2026-08-20 baseline, and do not authorize Sprint 3 implementation.

## Frozen backend baseline

The authoritative backend baseline consists of:

- `MASTER-V1-ENGINEERING-SPEC-FROZEN.md`
- `MASTER-V1-DELIVERY-PLAN-FROZEN.md`
- `docs/architecture/*`
- `docs/adr/*`
- `docs/delivery/*`
- `docs/sprints/*`
- `docs/agents/*`

Key frozen additions in this revision:

- V1 is an **Inventory & Commerce Management System with AI Insights**, not a POS-first application.
- Physical Store, Wholesale, Shopee, Lazada, and TikTok Shop are recognized sales channels.
- Shopee/Lazada/TikTok Shop integrations are **read/event-only toward the marketplace** in V1.
- Marketplace events may update **our internal authoritative state** through application use cases; V1 may not mutate marketplace stock, listings, prices, or orders.
- Inventory tracks **On Hand**, **Reserved**, and **Available**. Orders reserve; shipment consumes reserved stock and reduces physical On Hand.
- Marketplace settlement is separate from inventory movement.
- V1 payment semantics distinguish the actual collection rail from payment timing. PaymentMethods are **CASH**, **GCASH**, **MAYA**, **BANK_TRANSFER**, and **CARD**; PaymentTerms/SettlementModes are **PAY_NOW**, **COD**, and **CREDIT_AR**. The authoritative persisted payment facts are Order.totalAmount and actual Payment records whose amount is money applied to the Order; paidAmount, outstandingAmount, and paymentStatus are derived.
- Payment.amount is the amount applied to the Order, not raw cash tendered. TenderedAmount and ChangeAmount are POS interaction facts only, are not authoritative Commerce state, and are not persisted in V1. Overpayment/store credit is not a normal V1 state.
- Physical Store POS is **PAY_NOW only** and cannot use COD or CREDIT_AR. Wholesale may use PAY_NOW, COD, or CREDIT_AR; Owner/Manager may authorize CREDIT_AR, while Cashier may not create or complete a CREDIT_AR sale.
- V1 manual discounts are line-level, per-unit, fixed PHP monetary amounts represented by Money. Owner/Manager may apply them; Cashier may not. Percentage and arbitrary Order-level discounts are not supported.
- Wholesale uses an explicitly negotiated per-unit PHP base price, not Retail, Technician, or a persistent Wholesale Catalog tier. Wholesale pricing and order-line facts are snapshotted on OrderItem.
- Wholesale fulfillment has the minimal authoritative states **RESERVED**, **FULFILLED**, and **CANCELLED**. Reservation precedes physical stock-out; fulfillment consumes the reservation and uses `SALE_SHIPMENT`; pre-fulfillment cancellation releases the reservation without a physical movement. Payment and fulfillment remain separate dimensions.
- Immediate Physical Store handoff uses immutable StockMovement **SALE_FULFILLMENT**. Shipment-based fulfillment, including marketplace shipment, uses **SALE_SHIPMENT**. Reservation creation/release remains non-physical.
- Internal V1 Commerce operates authoritatively in **PHP**. Money remains currency-aware and uses bigint minor units, exact arithmetic, and explicit ISO currency; V1 has no FX or multi-currency settlement.
- Marketplace returns never restock automatically. Physical receipt is tracked, then a human decides Sellable vs Unsellable.
- V1 supports virtual bundles/packages and explicit discount snapshots.
- Catalog owns the current internal physical selling-price definitions: **RETAIL** and **TECHNICIAN**. Acquisition/capital cost is separate from selling-price tiers, and Technician is independently configured rather than a fixed formula or generic discount.
- Retail is the normal/default physical-store customer price. Technician is a separately configured price for technicians/trade customers. Changes to both internal prices remain historically traceable.
- Owner/Manager may see acquisition cost, Retail, and Technician prices and may manage approved Catalog pricing. Cashier may see Retail and Technician prices in read-only operational projections, but not acquisition cost or margin/profit.
- Cashier may explicitly select Retail or Technician during a permitted physical sale in Sprint 3; completed OrderItems snapshot the selected tier, applied base price, separate manual discount, and final amount.
- Pricing is channel-aware. Marketplace listed prices are provider-owned observed/read-only data and remain separate from internal Retail and Technician prices. Fixed platform fee percentages are never hard-coded.
- Marketplace listing mapping uses provider-issued durable identifiers after confirmation; seller SKU is a preferred bootstrap/match signal, not the sole permanent identity.
- Marketplace credentials are high-value production secrets protected using application-level authenticated encryption with an external KMS/key-management boundary.

Sprint boundary: Sprint 2 inventory semantics remain unchanged. Catalog pricing evolution, physical-sale tier selection, payment balance/tender semantics, fixed-PHP line discounts, negotiated Wholesale pricing, Wholesale reservation/fulfillment, and PHP Commerce rules belong to Sprint 3 Commerce/POS implementation.

## Frozen frontend baseline

The authoritative frontend baseline is:

- `FRONTEND-UI-SPEC-FROZEN.md`
- `docs/frontend/mockups/*.png`

The mockups establish visual direction, hierarchy, density, shell/navigation, tables, drawers, status treatment, and enterprise SaaS tone. The written UI specification is authoritative for behavior and data semantics when a mockup is illustrative.

The product name/logo shown inside generated mockups is a placeholder and is **not** a locked brand decision.

## Change control

No implementation agent may silently change this baseline.

If implementation requires a change to module boundaries, data ownership, transaction semantics, security, marketplace authority, inventory semantics, or major UI information architecture, the agent must stop that portion and report:

```text
ARCHITECTURE DECISION REQUIRED
Current baseline:
Issue:
Options:
Recommendation:
Impact:
```

The architecture owner decides whether to amend the freeze.
