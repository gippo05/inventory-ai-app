# Intelligent Inventory & Commerce Management System - V1 Engineering Specification

Status: **FROZEN - V1 Architecture & Delivery Baseline v2**  
Freeze date: **2026-08-20**  
Living source of truth: version-controlled Markdown under `docs/`  
Architecture owner: **Human architecture owner**

> This specification supersedes the August 17, 2026 V1 architecture snapshot. V1 remains a modular monolith, but the product scope now reflects the real operating model discovered from a retailer/wholesaler using Physical Store, Shopee, Lazada, and TikTok Shop channels.

---

# 1. Product Definition

V1 is an **intelligent inventory and commerce management system with built-in POS, wholesale support, read/event-only marketplace integrations, deterministic analytics, and AI-assisted business insights**.

It enables a business to:

- manage products, bundles/packages, images, acquisition cost, and internal Retail/Technician pricing;
- maintain trustworthy physical inventory with immutable stock history;
- distinguish `On Hand`, `Reserved`, and `Available` stock;
- process in-store/POS and wholesale sales;
- ingest Shopee, Lazada, and TikTok Shop orders and lifecycle updates without writing changes back to those marketplaces;
- reserve stock when an authoritative marketplace order is accepted/imported;
- reduce physical inventory when the marketplace reports the item as shipped/fulfilled;
- track marketplace revenue as pending settlement until provider settlement/completion evidence is received;
- track marketplace returns through return-in-progress and physically-received states;
- require a human Sellable/Unsellable inspection decision before a returned unit can re-enter sellable inventory;
- support virtual bundles/packages whose stock availability is derived from component inventory;
- support manual/wholesale discounts and immutable order-line pricing snapshots;
- display observed marketplace listed prices separately from internal Retail and Technician pricing;
- reconcile gross order value, discounts, fee/adjustment lines when provider data is available, and net settlement;
- view operational dashboards, inventory risk, sales/channel performance, returns, settlement, and mapping exceptions;
- receive AI explanations grounded in deterministic business data.

## 1.1 V1 channels

- `PHYSICAL_STORE`
- `WHOLESALE`
- `SHOPEE`
- `LAZADA`
- `TIKTOK_SHOP`

POS is one commerce channel/workflow, not the center of the architecture.

---

# 2. Actors and Authorization

## Owner

Organization-level authority plus full operational authority. May manage business settings, Managers/Cashiers, catalog, pricing, stock, bundles, marketplace connections/mappings, sales, refunds/returns, analytics, and AI insights. May see acquisition cost, Retail price, and Technician price.

## Manager

Broad operational authority. May manage products/pricing, receive/adjust stock, manage Cashiers, process sales, review marketplace mappings, decide returned-item sellability, approve refunds, and view analytics/AI. May see acquisition cost, Retail price, and Technician price. Cannot transfer ownership or change ownership/security-sensitive organization settings.

## Cashier

Narrow POS role. May process permitted sales, view permitted transaction history, void unfinished carts, and request refunds. Through a read-only operational inventory projection, may view Product name, SKU, image where available, Retail price, Technician price, On Hand, Reserved, Available, and Location label. Acquisition cost, margin/profit, StockMovement history, and StockReservation source/history/details remain hidden. Cashier cannot adjust inventory, change Catalog pricing, administer marketplace connections/mappings, or approve own refund requests.

Authorization remains enforced server-side through centralized permissions resolved from trusted membership context. UI visibility is convenience, not security.

---

# 3. Locked V1 Policies

- Negative `Available` inventory is prohibited.
- `Available = OnHand - Reserved` for standard sellables; bundle availability is derived from component availability.
- Marketplace order creation/import reserves mapped inventory; it does not reduce physical `OnHand` until shipment/fulfillment.
- Marketplace cancellation before shipment releases reservation without creating a physical stock-out movement.
- Shipment consumes reservation and reduces physical `OnHand` in one authoritative operation.
- Marketplace settlement never changes physical inventory by itself.
- A marketplace return does not imply restocking.
- A physically received return requires an explicit Sellable/Unsellable decision before inventory changes.
- Sellable returns add inventory through an immutable `RETURN_RESTOCK` movement; unsellable returns remain audited but do not re-enter sellable stock.
- Partial refunds remain supported.
- Products with history are archived, not deleted.
- V1 supports one physical Location per Business, while Business/Location remain structural for future multi-location.
- Product variants are deferred unless required by a marketplace identifier mapping; external provider model/SKU identifiers are preserved in the integration layer without introducing general product variants to the V1 Catalog domain.
- Uncompleted POS carts are temporary and are not persisted as authoritative business records.
- AI is read/analyze/explain/recommend only and never performs authoritative mutations.
- No vector RAG in V1.
- Shopee, Lazada, and TikTok Shop integrations are read/event-only **toward the marketplace** in V1.
- V1 contains no capability to update marketplace price, stock, listing content, cancel orders, or perform marketplace operational actions.
- Marketplace listed prices and fee rates are never inferred from a fixed platform percentage.

---

# 4. Explicit Non-Goals for V1

- full ERP/accounting/payroll/CRM;
- supplier automation or automatic purchase-order execution;
- autonomous AI actions;
- multi-location operations UI;
- offline-first POS;
- fiscal receipt/tax hardware compliance;
- generalized warehouse bins/quarantine workflows;
- product variants as a general Catalog feature;
- vector database/RAG;
- Redis/external queue broker;
- microservices;
- marketplace writeback/synchronization of stock, price, listings, promotions, or order actions;
- automated returned-item quality judgment.

---

# 5. Domain Model

## 5.1 Tenant root

### Business

The tenant/organization. Every business-owned record is scoped to a Business.

Security invariant: **Business A must never read or mutate Business B data.**

### BusinessMembership

Connects a User to a Business with `OWNER`, `MANAGER`, or `CASHIER` role. Roles resolve to centralized permissions.

### Location

One active physical Location per Business in V1. Remains explicit so inventory ownership can expand later.

## 5.2 Catalog

### Product

One internal sellable SKU.

Owns:

- internal ID;
- seller/internal SKU;
- name/category/status;
- current acquisition/capital cost;
- current RETAIL selling price;
- current TECHNICIAN selling price;
- archive state.

Product does **not** own stock quantity.

### Bundle

A virtual sellable package/kit made from component Products.

`BundleComponent` stores Product + required quantity. V1 bundles do not own independent physical stock. Bundle availability is derived from component `Available` quantities.

A bundle may have its own current RETAIL and TECHNICIAN selling prices and may be mapped to marketplace listings.

### ProductImage

Provider-neutral object metadata for Cloudflare R2-backed media. Product media remains structurally separate from Product.

## 5.3 Inventory

### InventoryPosition

Represents Product X at Location Y.

Tracks:

- `onHandQuantity` - physically present units;
- `reservedQuantity` - committed to accepted/open authoritative orders but not yet physically shipped;
- `availableQuantity` - deterministic `onHand - reserved` value/read model.

Invariants:

- `onHand >= 0`;
- `reserved >= 0`;
- `reserved <= onHand`;
- `available >= 0`.

### StockReservation

Audited reservation/commitment for an order line. Must be idempotent and linked to source order/line. Cancellation releases it; shipment consumes it.

### StockMovement

Immutable physical-stock history. Examples:

- `STOCK_RECEIVED`
- `SALE_SHIPMENT`
- `RETURN_RESTOCK`
- `DAMAGE`
- `ADJUSTMENT_GAIN`
- `ADJUSTMENT_LOSS`

Reservation creation/release is not itself a physical stock movement; it is auditable reservation state.

## 5.4 Sales / Commerce

### Order

Provider-neutral authoritative commerce record for Physical Store, Wholesale, or Marketplace channels.

Core dimensions are separated:

- channel/source;
- fulfillment status;
- settlement/payment status;
- return/refund status.

Marketplace provider statuses are translated by infrastructure adapters into our internal lifecycle; domain/application code must not depend directly on provider-specific status enums.

### OrderItem

Immutable historical snapshot of:

- internal target (`PRODUCT` or `BUNDLE`);
- product/bundle name/SKU snapshots;
- quantity;
- selected price tier snapshot for internal physical sales (`RETAIL` or `TECHNICIAN`) where applicable;
- configured/applied tier base price snapshot;
- listed/base price snapshot for marketplace lines where applicable;
- seller/manual discount snapshot;
- provider/platform discount snapshot when supplied;
- final unit price and net line amount;
- unit cost snapshot or deterministic COGS basis;
- external provider line identifiers where applicable.

Historical reporting never depends on today's price/cost.

### Payment / Settlement

Physical/POS payment remains distinct from marketplace settlement.

Marketplace settlement tracks at minimum:

- `PENDING`;
- `SETTLED`;
- `REVERSED/ADJUSTED` when provider evidence requires it.

Provider fee/adjustment detail is stored as extensible lines rather than hard-coded platform percentages.

### MarketplaceFeeLine

Stores provider financial line types and normalized categories such as Commission, Transaction Fee, Shipping/Service, Seller Program, Affiliate, Refund/Adjustment, Other. Provider raw labels remain available for reconciliation.

## 5.5 Refunds and Returns

Refund and Return remain separate concepts.

A marketplace return lifecycle may be imported automatically, but physical inventory only changes after:

1. provider/source indicates return is received or the user confirms physical receipt;
2. Owner/Manager inspects the item;
3. human chooses `SELLABLE` or `UNSELLABLE`.

`SELLABLE` -> `RETURN_RESTOCK` + inventory increase.  
`UNSELLABLE` -> no sellable inventory increase; audit retained.

## 5.6 Marketplace Integration

### MarketplaceConnection

Provider-neutral connection between one Business and an authorized marketplace shop/account.

Stores non-secret metadata such as provider, external shop/account identifiers, status, authorization timestamps, expiry metadata, and sync health.

Access/refresh credentials are stored only as encrypted server-side secrets according to ADR-007.

### MarketplaceListingMapping

Tenant-scoped durable bridge from provider listing/SKU/model identity to one internal Product or Bundle.

Permanent mapping identity uses:

- MarketplaceConnection + provider-issued external line/sellable identifiers.

Seller SKU is a preferred bootstrap signal. If the same SKU is used internally and on the marketplace, the system may propose an exact-SKU match. Once confirmed, the durable mapping is provider-ID based.

Unmapped marketplace items may be imported for visibility but **must not mutate reservation or inventory state**.

### Observed marketplace listing price

Marketplace prices are read-only observations. The app displays the latest observed provider listed price and sync timestamp but cannot change it in V1.

---

# 6. Critical Transaction Flows

## 6.1 CompletePhysicalSale

One transaction coordinates authorization, authoritative pricing, stock validation/consumption, Order/OrderItems, Payment, StockMovements, idempotency, and outbox.

## 6.2 ImportMarketplaceOrder / ReserveMarketplaceOrder

For each mapped line:

- validate mapping and active internal target;
- expand Bundle components deterministically;
- reserve required component/Product quantities;
- persist/merge provider order snapshot;
- create idempotency/integration receipt and outbox data as required.

If any line is unmapped or inventory reservation cannot be safely performed, order visibility may persist but the mutation is placed in an explicit blocked/attention state rather than guessed.

## 6.3 MarketplaceShipmentConfirmed

One authoritative operation:

- confirms previously reserved source quantities;
- consumes reservation;
- decreases physical `OnHand`;
- writes immutable StockMovement(s);
- marks fulfillment state;
- marks marketplace settlement as Pending if applicable;
- writes idempotency/outbox records.

All authoritative effects commit or roll back together.

## 6.4 MarketplaceCancellationBeforeShipment

Release reservation; physical OnHand remains unchanged.

## 6.5 MarketplaceSettlementObserved

Updates financial/settlement state and fee/adjustment lines only. No physical inventory mutation.

## 6.6 MarketplaceReturnObserved

Updates return lifecycle only. No automatic restock.

## 6.7 InspectReturnedItem

Owner/Manager decision:

- Sellable -> atomically record inspection/ReturnItem state + InventoryPosition increase + `RETURN_RESTOCK` StockMovement + outbox/idempotency;
- Unsellable -> atomically record inspection/ReturnItem state; no sellable inventory increase.

---

# 7. System Architecture

V1 remains a **Modular Monolith**.

Logical modules:

- Organization
- Catalog
- Inventory
- Sales
- Intelligence
- AI Insights

Marketplace integration is **not a new business module** in V1. Provider adapters live primarily inside Sales Infrastructure, with explicit public capabilities to Inventory for reservation/physical-stock mutations.

```text
src/
  app/                         # Next.js presentation + HTTP entry adapters
  modules/
    organization/
    catalog/
    inventory/
    sales/
      infrastructure/
        marketplace/
          shopee/
          lazada/
          tiktok-shop/
    intelligence/
    ai-insights/
  shared/
```

Provider APIs, SDKs, webhook payloads, HTTP types, and credentials must never leak into Domain.

---

# 8. Reliability Tiers

## Tier 1 - Authoritative Business Core

Authentication context, authorization, orders, payments/settlements, inventory positions, reservations, stock movements, refunds/returns, mapping decisions, idempotency, integration receipts, and transactional outbox.

## Tier 2 - Derived Intelligence

Dashboards, channel performance, product performance, sales velocity, inventory risk, forecasting, restock recommendations, settlement summaries. Rebuildable/eventually consistent.

## Tier 3 - AI Insights

Best-effort summaries/Q&A/explanations. AI outage must not impair Tier 1 or Tier 2.

---

# 9. Marketplace Event Ingestion and Reliability

Provider push/webhook delivery is treated as an external fact source, not a direct DB command.

```text
Marketplace
  -> HTTPS webhook/notification adapter
  -> provider authenticity verification
  -> shape validation
  -> persist integration receipt/raw audit metadata
  -> tenant/shop resolution
  -> idempotency/replay check
  -> provider mapper/normalizer
  -> application use case
  -> authoritative transaction
  -> outbox
```

Rules:

- duplicate events must be safe;
- out-of-order events must not regress lifecycle incorrectly;
- reconciliation/polling/backfill is required because webhooks cannot be assumed perfect;
- raw provider payload retention must follow privacy/minimization policy and must not be exposed to AI by default;
- provider failure never bypasses domain invariants.

---

# 10. Marketplace Authentication and Credential Security

Seller/shop authorization is performed by the marketplace provider. The application **never collects or stores the seller's marketplace password**.

Provider-specific authorization and token refresh behavior is isolated behind Infrastructure adapters.

Security baseline:

- access/refresh tokens are high-value production secrets;
- plaintext tokens never reach the browser, analytics, AI, logs, error traces, or general application responses;
- tokens are encrypted at application level with authenticated encryption;
- encryption/wrapping key material is separated from PostgreSQL using an external KMS/key-management boundary;
- production/staging/dev marketplace credentials are isolated;
- provider app secrets/partner keys remain server-only;
- minimum required marketplace scopes/permissions are requested;
- webhook signatures/authenticity are verified using provider-supported mechanisms;
- network allowlisting/fixed egress is used where supported and practical;
- credential refresh/rotation is concurrency-safe and audited;
- production connection to a real high-value store requires the Marketplace Production Security Gate.

See ADR-007.

---

# 11. Multi-Tenant Security

Every first-party operation runs inside trusted server-side `ExecutionContext` containing actor, business, location, membership, role.

Marketplace callbacks do not have a human ExecutionContext. They establish tenant scope only by verified provider connection identity and server-side lookup. A callback-supplied tenant ID is never trusted.

Application authorization + PostgreSQL/RLS remain defense-in-depth.

---

# 12. Persistence and Transactions

- Drizzle remains Infrastructure-only.
- `supabase/migrations/` remains authoritative migration history.
- Tier-1 use cases own transaction boundaries.
- Repositories share one transaction context for one authoritative operation.
- targeted raw SQL is permitted for clear PostgreSQL concurrency behavior.
- idempotency keys are scoped by Business + provider/source + external event/operation identity.
- applied migrations are immutable; fixes use new migrations.

---

# 13. Transactional Outbox and Async Processing

Transactional outbox remains mandatory where post-commit derived processing is required.

Supabase Edge Functions remain the V1 async execution mechanism for outbox dispatch, focused processors, scheduled reconciliation, and AI scheduled work.

Provider webhook request handling should acknowledge quickly after safe receipt/persistence when provider protocol allows, with heavier work performed through controlled processors/use cases.

---

# 14. Pricing and Discount Rules

## Current internal physical selling prices

Catalog owns the current internal physical selling-price definitions for each Product/Bundle:

- **RETAIL** — the normal/default physical-store customer selling price;
- **TECHNICIAN** — a separately configured selling price intended for technicians/trade customers.

Technician is independently configured. It is not derived from Retail by a fixed percentage and is not a generic manual discount. Acquisition/capital/unit cost is a business cost, not a selling-price tier.

Owner and Manager may see acquisition cost, Retail, and Technician prices and may manage approved Catalog pricing. Cashier may see Retail and Technician prices in read-only operational projections, but acquisition cost and margin/profit remain hidden.

Changes to Retail and Technician definitions must remain historically traceable. Historical reporting never depends on today's price/cost.

## Marketplace listed price

Provider-owned observed data. Stored/displayed with provider, listing identity, value, currency, observed time. Read-only in V1.

## Order pricing

During a permitted physical sale, Cashier may explicitly select Retail or Technician; no Manager approval is required merely to select Technician in V1. Every completed OrderItem snapshots the price/discount facts actually used, including selected price tier, configured/applied tier base price, separate manual discount if any, and final unit/line amount. A Technician sale is not represented as a Retail price reduced by a manual discount. Marketplace adapters map available provider financial fields without inventing values. Wholesale remains a separate Commerce channel/workflow and is not silently equivalent to Technician pricing.

## Fee rates

No fixed Shopee/Lazada/TikTok percentage is authoritative in domain logic. Platform fee structures vary and can change. V1 stores actual provider-reported financial lines when available.

---

# 15. Intelligence and AI

Deterministic analytics may include:

- gross orders/sales;
- units sold/shipped;
- pending vs settled marketplace value;
- channel net settlement when provider data exists;
- seller/provider discounts;
- marketplace fee/adjustment summaries;
- return/unsellable rates;
- fast/slow movers;
- inventory coverage and stockout risk;
- bundle demand derived from component consumption;
- restock recommendations;
- mapping/sync exception counts.

AI consumes approved structured facts only and explains/prioritizes them. It may not infer missing fees, settlements, stock, or mappings.

Cloudflare Workers AI remains the initial provider behind `AiInsightProvider`. No RAG in V1.

---

# 16. Product Media

Cloudflare R2 remains the V1 product image/object store behind provider-neutral `ObjectStorage`. Upload validation, tenant-aware object keys, metadata stripping/compression where appropriate, and no provider URL as authoritative Product state.

---

# 17. Testing Strategy

## Domain

Highest-risk examples:

- reservations cannot exceed OnHand;
- Available cannot be negative;
- cancellation releases reservation without physical movement;
- shipment consumes exactly the reservation and decreases OnHand once;
- duplicate shipment event cannot double-decrement stock;
- unmapped marketplace lines cannot mutate inventory;
- bundle reservation/consumption expands correct component quantities;
- sellable return restores stock once; unsellable return never restores stock;
- marketplace settlement cannot change physical stock;
- discount/price snapshots remain historical.

## Application

Test CompletePhysicalSale, ImportMarketplaceOrder, ReserveMarketplaceOrder, MarketplaceShipmentConfirmed, MarketplaceCancellationBeforeShipment, MarketplaceSettlementObserved, MarketplaceReturnObserved, InspectReturnedItem, ReceiveStock, AdjustStock, refund flows.

## Integration

Real PostgreSQL for transaction rollback, concurrent reservation/checkout, idempotency, outbox atomicity, token-record access controls, mapping uniqueness, tenant/RLS isolation, migrations.

Marketplace provider adapters use deterministic fixtures/mocks in normal CI. Live/sandbox provider tests are separate gated suites.

## E2E

Critical journeys:

1. create Product -> receive stock -> physical sale -> stock decreases;
2. connect/mock marketplace -> exact-SKU mapping confirmation -> order reserves -> shipped event decreases OnHand -> settlement changes financial state only;
3. marketplace return -> physically received -> Manager marks Sellable -> stock +1;
4. bundle order reserves/ships component inventory;
5. Owner dashboard surfaces low stock, pending settlement, unmapped item, and return inspection attention.

---

# 18. Architecture Enforcement and CI

Architecture is part of correctness.

Required gates:

1. lint;
2. typecheck;
3. relevant unit tests;
4. relevant application/integration tests;
5. architecture checks;
6. build.

Conditional gates:

- DB change -> migration verification/clean rebuild;
- RLS/security change -> tenant/security tests;
- marketplace auth/credential change -> secret-redaction/KMS/authorization tests;
- webhook/integration change -> signature/idempotency/replay/out-of-order tests;
- critical inventory transaction change -> concurrency/idempotency tests;
- AI change -> deterministic adapter tests/evaluation as applicable.

Forbidden imports continue to enforce Domain purity and module boundaries.

---

# 19. Definition of Done

A task is complete only when:

- behavior matches task contract and acceptance criteria;
- owning module and allowed dependencies are correct;
- invariants and authorization are preserved;
- transaction/idempotency/audit semantics are correct;
- tenant/location/provider-connection scope is proven;
- persistent changes have migrations;
- relevant tests and security gates pass;
- lint/typecheck/architecture/build gates pass;
- documentation impact is reviewed and updated;
- no unapproved architecture change is introduced.

For marketplace work additionally:

- no plaintext credential exposure;
- no marketplace write capability introduced;
- unmapped items fail safely;
- webhook authenticity/replay/idempotency behavior is tested;
- provider status mapping is explicit;
- provider outages do not corrupt authoritative state.

---

# 20. Agentic Development Protocol

The human user remains the architecture owner.

Agents execute the frozen baseline, identify conflicts, propose options, and may not silently alter architecture.

Every implementation task defines:

```text
TASK ID / TITLE
GOAL
OWNING MODULE
ALLOWED DEPENDENCIES
INVARIANTS
TRANSACTION BEHAVIOR
AUTHORIZATION
TENANT / LOCATION / PROVIDER SCOPE
IDEMPOTENCY
SECURITY / SECRET HANDLING (when applicable)
ACCEPTANCE CRITERIA
TEST REQUIREMENTS
OUT OF SCOPE
LEARNING OWNERSHIP
DOCUMENTATION IMPACT
```

---

# 21. Provider Documentation Baseline

Provider behavior must be re-verified against official documentation immediately before each provider sprint because APIs/scopes/policies change.

Official references used during the August 20, 2026 architecture discovery:

- Shopee shop authorization: https://open.shopee.com/developer-guide/20
- Shopee API authentication/calls: https://open.shopee.com/developer-guide/16
- Shopee push mechanism: https://open.shopee.com/developer-guide/18
- Shopee order detail: https://open.shopee.com/documents/v2/v2.order.get_order_detail?module=94&type=1
- Lazada seller authorization (OAuth 2.0): https://open.lazada.com/apps/doc/doc?docId=108260&nodeId=10777
- Lazada finance API: https://open.lazada.com/apps/doc/doc?docId=108249&nodeId=10705
- TikTok Shop seller authorization: https://partner.tiktokshop.com/docv2/page/authorization-guide-202309
- TikTok Shop webhooks overview: https://partner.tiktokshop.com/docv2/page/tts-webhooks-overview
- TikTok Shop authorized shops: https://partner.tiktokshop.com/docv2/page/get-authorized-shops-202309

---

# 22. Closing Freeze

This backend architecture is frozen for V1 implementation as of **2026-08-20**.

Any new requirement that changes module ownership, marketplace authority, credential handling, inventory reservation/physical-stock semantics, pricing authority, or transaction behavior requires explicit architecture-owner approval before implementation.
