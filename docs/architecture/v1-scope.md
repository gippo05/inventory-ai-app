# V1 Scope - Frozen 2026-08-20

V1 is an Inventory & Commerce Management System with POS/wholesale, virtual bundles, trustworthy inventory, deterministic analytics, AI insights, and read/event-only integrations for Shopee, Lazada, and TikTok Shop.

## Included

- Business/Location/Membership roles;
- Products, images, current internal RETAIL/TECHNICIAN pricing and acquisition cost;
- virtual bundles/packages;
- OnHand/Reserved/Available inventory;
- immutable StockMovement + audited reservations;
- immediate Physical Store stock-out through `SALE_FULFILLMENT` and shipment-based stock-out through `SALE_SHIPMENT`;
- POS and wholesale orders;
- PaymentMethods CASH, GCASH, MAYA, BANK_TRANSFER, and CARD;
- PaymentTerms/SettlementModes PAY_NOW, COD, and CREDIT_AR, with deferred/outstanding payment tracking and later actual collection;
- authoritative payment truth in Order.totalAmount plus actual applied Payment records; paidAmount, outstandingAmount, and paymentStatus are derived, while cash tender/change are POS-only and not persisted;
- PHP as the V1 authoritative internal Commerce currency with currency-aware Money;
- line-level, per-unit fixed-PHP manual discount snapshots separate from internal price-tier selection; percentage and arbitrary Order-level discounts are excluded;
- negotiated Wholesale per-unit PHP pricing snapshotted on OrderItem without a persistent Wholesale Catalog tier;
- minimal Wholesale fulfillment lifecycle RESERVED/FULFILLED/CANCELLED with reservation-first stock semantics;
- marketplace orders, shipment-triggered stock deduction, pending settlement, return lifecycle;
- marketplace listing mapping using provider IDs, with seller SKU as preferred bootstrap signal;
- observed marketplace prices;
- refunds/returns with manual sellability inspection;
- analytics/restock intelligence;
- Cloudflare Workers AI insight layer;
- Shopee/Lazada/TikTok Shop read/event adapters;
- marketplace credential KMS security gate.

## Explicitly excluded

Marketplace writeback (stock/price/listing/order actions), full ERP/accounting/credit management, FX and multi-currency settlement, multi-location operations, generalized product variants, supplier automation, offline-first POS, autonomous AI, microservices, vector RAG.
