# V1 Scope - Frozen 2026-08-20

V1 is an Inventory & Commerce Management System with POS/wholesale, virtual bundles, trustworthy inventory, deterministic analytics, AI insights, and read/event-only integrations for Shopee, Lazada, and TikTok Shop.

## Included

- Business/Location/Membership roles;
- Products, images, current internal RETAIL/TECHNICIAN pricing and acquisition cost;
- virtual bundles/packages;
- OnHand/Reserved/Available inventory;
- immutable StockMovement + audited reservations;
- POS and wholesale orders;
- explicit discount snapshots separate from internal price-tier selection;
- marketplace orders, shipment-triggered stock deduction, pending settlement, return lifecycle;
- marketplace listing mapping using provider IDs, with seller SKU as preferred bootstrap signal;
- observed marketplace prices;
- refunds/returns with manual sellability inspection;
- analytics/restock intelligence;
- Cloudflare Workers AI insight layer;
- Shopee/Lazada/TikTok Shop read/event adapters;
- marketplace credential KMS security gate.

## Explicitly excluded

Marketplace writeback (stock/price/listing/order actions), full ERP/accounting, multi-location operations, generalized product variants, supplier automation, offline-first POS, autonomous AI, microservices, vector RAG.
