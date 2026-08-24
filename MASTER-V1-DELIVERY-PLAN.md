# Intelligent Inventory & Commerce System - V1 Delivery Plan

Status: **FROZEN - Delivery Baseline v2**  
Freeze date: **2026-08-20**

> Sprints are ordered by dependency and risk. Core business semantics are proven before production marketplace credentials are connected. Shopee/Lazada/TikTok Shop are included in V1, but only as read/event integrations toward the marketplace.

## Sprint Roadmap

| Sprint | Theme | Primary Outcome | Indicative Focus Days |
|---|---|---|---:|
| 0 | Foundation & Local Platform | Reproducible local system with architecture/test/CI guardrails | 4-5 |
| 1 | Organization, Catalog, Media, Bundles & Pricing | Tenant context, products, virtual bundles, Retail/Technician pricing, R2 images | 8-11 |
| 2 | Inventory Core & Reservations | On Hand/Reserved/Available, immutable physical movements, safe reservation | 8-10 |
| 3 | Commerce Core: POS, Wholesale & Order Pricing | Transaction-safe physical/wholesale orders, discounts, historical snapshots | 9-12 |
| 4 | Refunds, Returns & Inspection | Audited financial refund and physical-return inspection semantics | 6-8 |
| 5 | Analytics & Restock Intelligence | Deterministic operational/channel dashboard and forecasting | 7-10 |
| 6 | AI Insights | Grounded Cloudflare Workers AI explanations over deterministic facts | 5-7 |
| 7 | Marketplace Foundation, Mapping & Security | Provider-neutral connections/mappings, KMS secret boundary, webhook infrastructure | 8-11 |
| 8 | Shopee Read/Event Integration | Authorized shop, catalog mapping, orders, shipment, returns, settlement reads | 7-10 |
| 9 | Lazada & TikTok Shop Read/Event Integrations | Second/third provider adapters prove marketplace abstraction | 10-14 |
| 10 | Hardening, UAT & Release | Security review, provider reconciliation, staging, regression, pilot release | 6-8 |

Indicative total: **78-106 focused development days**.

Planning range: **13-18 calendar weeks** under the existing assumption of roughly 4-6 focused development hours on most development days, with heavy Codex assistance and deliberate human learning ownership.

The marketplace range is intentionally broad because provider app approval, sandbox/test-shop availability, scopes, quotas, and exact webhook/finance capabilities must be re-verified during implementation.

## Dependency Flow

```text
Sprint 0 Foundation
  -> Sprint 1 Catalog/Bundles/Pricing
  -> Sprint 2 Inventory/Reservations
  -> Sprint 3 Commerce Core
  -> Sprint 4 Returns
  -> Sprint 5 Analytics
  -> Sprint 6 AI
  -> Sprint 7 Marketplace Foundation/Security
  -> Sprint 8 Shopee
  -> Sprint 9 Lazada + TikTok Shop
  -> Sprint 10 Hardening/UAT/Release
```

Frontend implementation may proceed in parallel **after stable application/query contracts exist**, using `FRONTEND-UI-SPEC-FROZEN.md` as the visual/interaction authority.

## Planning Principle

1. Prove business truth manually/internal first.
2. Add provider-neutral integration infrastructure.
3. Connect real marketplace data through read/event adapters.
4. Never let external providers bypass our invariants.
5. Never connect a real high-value production shop until the marketplace security gate passes.

## Learning-Owned Work

Human-first or pair-written before Codex accelerates analogous tasks:

- first `Money` value object;
- `InventoryPosition` with reservation behavior;
- first authoritative transaction use case;
- first bundle component calculation;
- first Drizzle repository and real PostgreSQL transaction test;
- first Cloudflare R2 adapter;
- first Cloudflare Workers AI adapter;
- first `MarketplaceConnection` credential-encryption flow;
- first provider authorization callback;
- first verified webhook ingestion/idempotency flow;
- first marketplace listing mapping workflow.

## Highest Schedule/Risk Areas

1. Inventory reservation + shipment concurrency and duplicate events.
2. Bundle expansion under reservation/consumption.
3. Returns/inspection/refund combinations.
4. Tenant isolation and RLS.
5. Marketplace credential encryption/KMS and secret redaction.
6. Provider webhook verification, replay, out-of-order events, and reconciliation.
7. Provider catalog/order identifier mapping.
8. Provider settlement field differences.
9. First-time provider app approval/sandbox access.

## Safe Parallelization

Safe:

- UI after stable contracts;
- provider-independent frontend screens while backend integration adapters are built;
- QA expansion on separate non-overlapping task;
- documentation after behavior stabilizes;
- analytics UI while derived processors are finalized.

Avoid:

- parallel edits to the same authoritative inventory/order transaction;
- multiple workers modifying marketplace credential/KMS code simultaneously;
- connecting real production marketplace credentials while adapter/security behavior is still under active development.

## Re-estimation Triggers

Re-estimate if V1 adds:

- marketplace writeback/sync;
- multi-location operations;
- generalized product variants;
- supplier/PO automation;
- accounting/tax compliance;
- offline-first POS;
- printer/hardware compliance;
- autonomous AI;
- additional providers beyond Shopee/Lazada/TikTok Shop;
- advanced warehouse states;
- public SaaS self-service onboarding/billing.

---

# Decision Gates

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
Before the first production UI implementation task, approve the concrete component/table/chart primitives while preserving the frozen UI information architecture and design system.

## DG-013 Business operating/base currency
Before authoritative Sales implementation, decide whether Business requires one operating/base currency and where that configuration is owned. Sprint 1 monetary values retain explicit currency codes but do not add Business currency configuration, currency conversion, or FX behavior.

## DG-014 Technician Pricing
**Resolved/Approved on 2026-08-24 by the architecture owner.** V1 internal physical selling-price tiers are **RETAIL** and **TECHNICIAN**. Catalog owns the current independently configured definitions for Products/Bundles; acquisition/capital/unit cost is separate from selling-price tiers. Technician is not a fixed Retail formula and is not a generic manual discount. Changes to both prices remain historically traceable.

Owner/Manager may see acquisition cost, Retail, and Technician prices and may manage approved Catalog pricing. Cashier may see Retail and Technician prices through a read-only operational projection, but not acquisition cost or margin/profit. During a permitted physical sale in Sprint 3, Cashier may explicitly select either tier without Manager approval merely for that selection. Completed OrderItems snapshot the selected tier, configured/applied tier base price, separate manual discount, and final amount. Wholesale remains a separate Commerce workflow, and marketplace listed prices remain provider-owned observed/read-only data separate from both internal tiers.

---

# Sprint 0 - Foundation & Local Platform

Goal: reproducible local platform, architecture boundaries, migrations, tests, CI.

Tasks: repository skeleton; local Supabase/Docker; migration authority + Drizzle skeleton; shared primitives; module skeleton/public surfaces; architecture lint/forbidden imports; test harness; deterministic seeds; CI baseline.

Exit: fresh clone boots, DB rebuilds from migrations/seeds, required gates green.

# Sprint 1 - Organization, Catalog, Media, Bundles & Pricing

Goal: trusted tenant/permissions plus products, virtual bundles, current Retail/Technician price definitions, and R2 media.

Key tasks:

- Business/Location/Membership + RLS;
- Supabase Auth + ExecutionContext + centralized permissions;
- Product/ProductImage schema and domain rules;
- Bundle/BundleComponent schema and virtual availability rules;
- Retail/Technician pricing and historical pricing query support;
- R2 ObjectStorage adapter and upload pipeline;
- Catalog commands/queries/UI;
- tenant isolation gate.

Exit: Products/Bundles can be managed without inventory quantity living in Catalog.

# Sprint 2 - Inventory Core & Reservations

Goal: trustworthy physical inventory and commitments.

Key tasks:

- InventoryPosition (`OnHand`, `Reserved`);
- StockReservation;
- immutable StockMovement;
- TransactionManager;
- Idempotency + transactional outbox;
- ReceiveStock/AdjustStock;
- Reserve/Release/Consume reservation capabilities;
- bundle component reservation calculation;
- inventory queries/history UI;
- concurrency/reliability gate.

Exit: no direct quantity edits; no negative Available; duplicate reservation/shipment cannot double-affect stock.

DG-014 does not change Sprint 2 inventory semantics or authorize Technician pricing implementation in Sprint 2.

# Sprint 3 - Commerce Core: POS, Wholesale & Order Pricing

Goal: unified internal Order model with physical/wholesale workflows and immutable Retail/Technician pricing and discount snapshots.

Key tasks:

- Order/OrderItem/Payment schema;
- SalesChannel model;
- current Catalog Retail/Technician definitions available to Commerce, with Catalog pricing evolution as necessary before or with Commerce/POS;
- physical POS cart + CompletePhysicalSale;
- explicit Retail/Technician selection for permitted physical sales; selecting Technician does not require Manager approval in V1;
- wholesale order workflow;
- manual/line discount rules remain separate from price-tier selection;
- OrderItem snapshots selected tier, configured/applied tier base price, separate manual discount, and final unit/line amounts;
- bundle sale expansion;
- order history/detail;
- concurrency/idempotency gate;
- frontend Orders/POS screens per frozen UI spec.

# Sprint 4 - Refunds, Returns & Inspection

Goal: financial refunds and physical return decisions without rewriting original orders.

Key tasks:

- Refund/Return/ReturnItem schema;
- partial refund domain rules;
- cashier request + approval;
- physical receipt/inspection state;
- Sellable vs Unsellable decision;
- return/reliability E2E.

# Sprint 5 - Analytics & Restock Intelligence

Goal: deterministic operational dashboard and decision support before AI.

Include:

- gross sales/orders;
- OnHand/Reserved/Available metrics;
- pending settlement;
- channel summaries;
- mapping/sync/return attention counts;
- movers, inventory risk, restock;
- rebuild/replay.

# Sprint 6 - AI Insights

Goal: grounded explanations over approved deterministic facts. Cloudflare Workers AI behind provider-neutral adapter; no RAG; no mutations.

# Sprint 7 - Marketplace Foundation, Mapping & Security

Goal: provider-neutral integration substrate before any real production shop connection.

Key tasks:

- MarketplaceConnection schema;
- MarketplaceListingMapping schema;
- ExternalListing identity/value object;
- seller-SKU exact-match suggestion engine;
- mapping review/bulk-confirm UI;
- blocked-unmapped order behavior;
- encrypted credential store abstraction;
- external KMS integration + key separation;
- secret/log redaction tests;
- authorization callback state/CSRF protection where applicable;
- generic webhook receipt + provider verification interface;
- integration receipt/idempotency/replay handling;
- scheduled reconciliation framework;
- marketplace connections/mapping frontend screen.

Exit: fake provider adapter proves connection -> mapping -> order -> reservation -> shipment -> settlement -> return lifecycle without marketplace write capabilities.

# Sprint 8 - Shopee Read/Event Integration

Goal: production-shaped Shopee adapter using official authorization and Open Platform reads/pushes.

Scope:

- shop authorization and token lifecycle;
- authorized shop identity binding to Business;
- catalog/listing read and seller-SKU mapping suggestions;
- order import/status update;
- shipment -> internal stock mutation through use case;
- return update tracking;
- settlement/finance read as supported/approved;
- webhook authenticity/replay/idempotency/reconciliation;
- provider fixture/sandbox tests;
- **no Shopee write endpoints**.

# Sprint 9 - Lazada & TikTok Shop Read/Event Integrations

Goal: prove the provider-neutral architecture against two additional marketplaces.

For each provider:

- seller authorization/token lifecycle;
- shop/account identity binding;
- listing/order ID and seller-SKU mapping;
- order/fulfillment events;
- return events;
- finance/settlement reads where supported;
- signed webhook validation and reconciliation;
- no marketplace writes.

# Sprint 10 - Hardening, UAT & Release

Goal: pilot-safe deployment for a real business.

Key tasks:

- observability and audit separation;
- RLS/security final audit;
- Marketplace Production Security Gate;
- provider sandbox/staging soak;
- query/index review;
- staging environment;
- CI-controlled migration/release path;
- full regression and E2E;
- Owner/Manager/Cashier UAT;
- documentation freeze verification;
- controlled production pilot.

## Marketplace Production Security Gate

Before a real high-value shop is connected:

- [ ] no plaintext marketplace credentials in DB/logs/client/AI;
- [ ] external KMS/key boundary operational;
- [ ] production runtime has least-privilege decrypt permission only;
- [ ] token refresh concurrency/rotation tests pass;
- [ ] provider app secrets are server-only and separately rotated;
- [ ] webhook signature/authenticity validation passes;
- [ ] replay/duplicate/out-of-order tests pass;
- [ ] provider shop -> Business mapping is tenant-safe;
- [ ] unmapped item cannot mutate inventory;
- [ ] production/staging/dev credentials are isolated;
- [ ] callback state/CSRF protections pass where applicable;
- [ ] provider permission scopes reviewed for minimum access;
- [ ] network/fixed-egress/IP controls reviewed where supported;
- [ ] secret scanning/dependency scanning clean;
- [ ] incident/revocation/reconnect runbook documented;
- [ ] architecture owner explicitly authorizes real-shop connection.

---

# Project Definition of Done

All task-specific acceptance criteria plus architecture, business correctness, persistence/security, testing, quality gates, documentation, and independent QA must pass.

A feature that visually works but violates marketplace read-only authority, stock reservation semantics, credential security, or module boundaries is **not complete**.
