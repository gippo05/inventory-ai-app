# Intelligent Inventory & Commerce System - Freeze Manifest

Status: **FROZEN**  
Freeze date: **2026-08-20**  
Architecture authority: **Human architecture owner**

This manifest freezes the product, backend architecture, delivery baseline, and frontend UI/UX baseline for V1 implementation.

## Amendment history

- Original V1 baseline freeze: **2026-08-20**
- Approved post-freeze amendment: **2026-08-24 — DG-014 Technician Pricing**

DG-014 amends the frozen pricing policy only. It does not retroactively change the original 2026-08-20 baseline or authorize implementation in Sprint 2.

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
- Marketplace returns never restock automatically. Physical receipt is tracked, then a human decides Sellable vs Unsellable.
- V1 supports virtual bundles/packages and explicit discount snapshots.
- Catalog owns the current internal physical selling-price definitions: **RETAIL** and **TECHNICIAN**. Acquisition/capital cost is separate from selling-price tiers, and Technician is independently configured rather than a fixed formula or generic discount.
- Retail is the normal/default physical-store customer price. Technician is a separately configured price for technicians/trade customers. Changes to both internal prices remain historically traceable.
- Owner/Manager may see acquisition cost, Retail, and Technician prices and may manage approved Catalog pricing. Cashier may see Retail and Technician prices in read-only operational projections, but not acquisition cost or margin/profit.
- Cashier may explicitly select Retail or Technician during a permitted physical sale in Sprint 3; completed OrderItems snapshot the selected tier, applied base price, separate manual discount, and final amount.
- Pricing is channel-aware. Marketplace listed prices are provider-owned observed/read-only data and remain separate from internal Retail and Technician prices. Fixed platform fee percentages are never hard-coded.
- Marketplace listing mapping uses provider-issued durable identifiers after confirmation; seller SKU is a preferred bootstrap/match signal, not the sole permanent identity.
- Marketplace credentials are high-value production secrets protected using application-level authenticated encryption with an external KMS/key-management boundary.

Sprint boundary: Sprint 2 inventory semantics remain unchanged. Catalog pricing evolution and physical-sale tier selection belong to Sprint 3 Commerce/POS implementation.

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
