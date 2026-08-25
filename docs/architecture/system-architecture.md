# System Architecture - Frozen V1

V1 is a Modular Monolith organized by business capability: Organization, Catalog, Inventory, Sales, Intelligence, AI Insights.

Marketplace providers are infrastructure adapters under Sales, not standalone business modules.

Critical rule: external marketplace events enter through verified HTTP adapters, normalize into internal application commands, and can mutate only our own authoritative state. No V1 capability writes to marketplace stock, price, listings, or orders.

Tier 1: auth/authorization, orders, actual applied payments and payment terms, derived payment balances/status, reservations, inventory, stock movements, refunds/returns, settlement state, mapping decisions, idempotency, integration receipts, outbox.

Internal authoritative Commerce money is PHP in V1. The shared Money representation remains currency-aware and exact; no floating-point authoritative amounts, FX, or implicit conversion are allowed.

Commerce pricing remains channel-aware: Physical Store resolves current Catalog Retail/Technician prices server-side; manual discounts are Owner/Manager-only line-level per-unit fixed-PHP values; Wholesale uses negotiated per-unit PHP transaction pricing without a persistent Wholesale Catalog tier. Payment status and fulfillment state remain separate dimensions.

Tier 2: rebuildable analytics/read models.

Tier 3: best-effort AI explanations.

Cross-module mutations use public application capabilities; no module may import another module's infrastructure/schema/repositories.
