# Intelligent Inventory & Commerce System - Frontend UI/UX Specification

Status: **FROZEN - Frontend Baseline v1**  
Freeze date: **2026-08-20**  
Authority: **Human architecture/product owner**

> This document is the official frontend implementation reference for V1. The generated mockups establish the desired enterprise-grade visual direction. This written specification is authoritative for behavior, channel scope, roles, and business-data semantics when any image contains illustrative or placeholder content.

> The `CommerceOS` name/logo shown in the mockups is a placeholder. Branding is not frozen.

---

# 1. Product UI Direction

Use an **operations-first enterprise SaaS** interface, not a POS-first interface and not a heavyweight ERP imitation.

Primary goals:

- surface current operational truth;
- prioritize exceptions and required human action;
- support dense datasets without feeling cluttered;
- keep status and lifecycle visible;
- make marketplace read-only authority obvious;
- provide fast keyboard/search/filter workflows for experienced operators;
- remain understandable for a first-time Owner/Manager.

Visual character:

- professional, clean, restrained;
- light neutral canvas with white surfaces;
- subtle borders, minimal shadows;
- blue as the primary interactive/accent family;
- semantic status colors used sparingly;
- data tables and side drawers are first-class UI patterns;
- compact but readable enterprise density;
- charts support decisions but never outrank action-required information.

---

# 2. Frozen Information Architecture

Desktop sidebar:

```text
MAIN
  Dashboard

COMMERCE
  Orders
  Returns
  POS

CATALOG & STOCK
  Products
  Inventory

CHANNELS
  Marketplaces

INSIGHTS
  Analytics
  AI Insights

ADMIN
  Team
  Settings
```

V1 channels shown in UI:

- Physical Store
- Wholesale
- Shopee
- Lazada
- TikTok Shop

Do not show unsupported channels as selectable V1 choices.

---

# 3. Application Shell

## Sidebar

- fixed/collapsible on desktop;
- icon + text labels;
- clear active state using pale primary tint and primary indicator;
- role-based visibility;
- collapse control at bottom.

## Top bar

- global search/command entry for Orders, Products, SKUs, and channels;
- optional date-range control on dashboard/analytics contexts;
- notifications/attention indicator;
- current user/avatar + role menu.

## Content canvas

- max-use of wide desktop viewport;
- consistent page title + subtitle/action row;
- 12-column responsive grid concept;
- tables typically occupy the majority of content width;
- contextual detail appears in a right-side drawer when that preserves list context.

---

# 4. Design Tokens and Visual Rules

These are product-level visual constraints, not a mandate for a particular component library.

## Typography

- use a modern neutral sans-serif suitable for data-heavy SaaS (Geist/Inter class);
- page title approximately 24-28px semibold;
- section title 16-18px semibold;
- body/table 13-14px;
- helper/meta 12px;
- use tabular numerals where practical for money/quantities.

## Spacing

- 4px base rhythm;
- common gaps: 8 / 12 / 16 / 24 / 32;
- cards 16-20px internal padding;
- table rows compact but with at least ~44px target height for normal desktop density.

## Radius and borders

- modest radius (roughly 8-12px visual target);
- thin neutral borders;
- shadows very subtle, primarily for overlays/drawers/popovers rather than every card.

## Semantic status treatment

- green: healthy/success/settled/completed/mapped;
- amber/orange: pending/attention/low stock/awaiting inspection;
- red: critical/error/unsellable/security issue;
- blue: informational/in-progress/primary action;
- purple may be used for AI/derived intelligence, not for authoritative operational warnings.

Never communicate status by color alone: always pair with label/icon/text.

---

# 5. Core Interaction Patterns

## Enterprise data table

Standard pattern:

- searchable;
- sortable columns where meaningful;
- filter chips/dropdowns;
- pagination or controlled virtualized list if scale requires it;
- status badges;
- row selection only when a meaningful bulk action exists;
- row click opens detail drawer/page;
- column density optimized for operational scanning;
- destructive actions live behind overflow menu/confirmation, never as noisy primary buttons.

## Right detail drawer

Use for Orders, Inventory/Product quick detail, and Marketplace Mapping where the operator should retain context from the list.

Drawer contains:

- identity/title/status;
- key metrics;
- lifecycle timeline;
- structured sections;
- action-required callout if relevant;
- deep-link to full page when detail exceeds drawer scope.

## Needs Attention pattern

Dashboard and relevant modules surface exceptions such as:

- low/critical stock;
- returns awaiting inspection;
- unmapped marketplace items;
- marketplace connection/auth issue;
- failed/retried integration processing;
- stale sync/reconciliation;
- settlement exception.

Every attention item must navigate directly to the workflow that resolves it.

## Loading/empty/error states

- skeletons for initial data loading;
- useful empty-state explanation + primary next action;
- errors explain whether business state is safe/unchanged;
- stale provider data clearly displays last-sync timestamp rather than pretending it is current.

---

# 6. Dashboard - Operations First

Primary question: **What needs my attention and what is happening in the business right now?**

Top KPI row should prioritize:

- Gross Orders / Sales (period-aware);
- Pending Settlement;
- Available Units;
- Reserved Units or Returns Awaiting Inspection depending role/layout.

Core dashboard sections:

1. `Needs Attention` list;
2. `Channel Performance` table/cards;
3. `Inventory Snapshot` (On Hand / Reserved / Available / status);
4. `Recent Orders` across channels;
5. one concise AI Insight/Recommendation panel;
6. optional small trend visuals only where they materially help.

Do not make decorative charts the first thing the user sees.

### Visual reference

![Operations Dashboard](docs/frontend/mockups/operations-dashboard.png)

---

# 7. Inventory

Page purpose: represent **physical stock truth plus commitments**.

Table columns should include at minimum:

- Product;
- Type (`Product` / bundle indicator where useful);
- SKU;
- On Hand;
- Reserved;
- Available;
- optional Reorder Point;
- channel exposure/mapping indicator;
- status.

Selecting a row opens quick detail with:

- Product identity/image/SKU;
- Acquisition cost (Owner/Manager only; hidden from Cashier);
- Retail price;
- Technician price;
- observed Shopee/Lazada/TikTok prices with last-sync time and read-only lock semantics;
- On Hand/Reserved/Available;
- recent stock movements/reservations;
- marketplace mapping state.

For bundles, the detail explains that availability is component-derived and exposes component constraints.

### Visual reference

![Inventory Screen](docs/frontend/mockups/inventory-screen.png)

---

# 8. Products and Bundles

Products page supports search/filter and `Add Product` / `Create Bundle` actions for authorized roles.

Product detail tabs/sections:

- Overview;
- Inventory;
- Pricing;
- Marketplaces;
- Activity.

Pricing behavior:

- Catalog owns current internal Retail and Technician prices;
- Retail is the normal/default physical-store customer price;
- Technician is independently configured for technicians/trade customers, is not a fixed Retail formula, and is not a generic manual discount;
- Retail and Technician prices may be edited by authorized Owner/Manager roles;
- Cashier may see both selling prices but cannot manage pricing; acquisition cost and margin/profit remain hidden;
- marketplace prices display as **Observed / Managed on marketplace** and are read-only;
- order history uses immutable transaction snapshots.

Bundle UI:

- explicit bundle badge;
- component list + quantities;
- derived available bundle count;
- bundle Retail and Technician prices;
- mapped marketplace listings.

---

# 9. Orders

One unified Orders experience, not separate apps per marketplace.

Primary tabs/filters:

- All;
- Physical;
- Wholesale;
- Shopee;
- Lazada;
- TikTok Shop.

Secondary filters:

- fulfillment;
- settlement/payment;
- payment terms (`PAY_NOW`, `COD`, `CREDIT_AR`);
- payment state (unpaid, partially paid, paid) where applicable;
- return/refund state;
- mapped/unmapped exception;
- date.

Recommended columns:

- Order #;
- Channel;
- Customer/Source (privacy-appropriate);
- Items;
- Fulfillment;
- Settlement;
- Amount;
- Date;
- attention indicator.

Order detail drawer/page:

- provider/internal IDs;
- channel;
- lifecycle timeline: Ordered -> Reserved -> Shipped -> Delivered -> Settled (provider-dependent states normalized for UI);
- immutable item snapshots;
- mapping state for each line;
- inventory impact section;
- payment terms, recorded PaymentMethod(s), Total, derived Paid, derived Outstanding, and derived payment state;
- Payment amounts represent money applied to the Order; tendered cash and change may be shown during checkout but are not authoritative persisted Commerce state;
- internal Commerce amounts are displayed in PHP;
- settlement section;
- provider deep-link when safe/useful;
- no marketplace mutation buttons in V1.

If any line is unmapped, show an amber blocking callout and `Map Item` action. Do not show a successful inventory mutation for an unmapped line.

Wholesale Orders may show `PAY_NOW`, `COD`, or `CREDIT_AR` where permitted, along with `RESERVED`, `FULFILLED`, or `CANCELLED` state, negotiated per-unit pricing, Total, derived Paid, derived Outstanding, and derived payment state. Deferred Wholesale Orders must not appear as physically fulfilled or reduce On Hand before actual fulfillment. Keep this UI within the existing Orders workflow; do not add delivery/logistics management here.

### Visual reference

![Orders Screen](docs/frontend/mockups/orders-screen.png)

---

# 10. Returns & Inspection

**Approved Sprint 4 amendment — 2026-09-06:** Internal ReturnItem states are RECORDED, RECEIVED and INSPECTED. Receipt accepts the full recorded quantity. Inspection accepts whole-unit sellable/unsellable quantities summing to that quantity; Bundle quantities represent whole Bundle units, never individual components. Cashier may record Returns, receipt and refund requests but cannot inspect or approve refunds. Owner/Manager approval confirms the actual financial Refund. Show gross Paid, Refunded, Net Paid and Outstanding separately; refund never reopens receivables. Missing unambiguous historical Bundle composition blocks positive sellable restock and explains the need for manual reconciliation outside this workflow. Preserve existing navigation and avoid adding a shipping workflow for the In Transit tab. See the binding Sprint 4 contract.

Returns is a first-class screen because it contains required human decisions.

Tabs:

- Awaiting Return;
- In Transit;
- Awaiting Inspection;
- Completed.

Return row shows channel, original order, item, quantity, provider return status, inspection status, refund status, received timestamp, action.

Inspection workflow:

```text
Physical return received
        -> inspect item
        -> optional internal note/condition
        -> [Restock as Sellable] or [Mark Unsellable]
```

Before confirmation, show explicit inventory impact preview:

- Sellable -> On Hand + quantity, Available + quantity (subject to current reservations);
- Unsellable -> no sellable inventory increase.

Actions require Owner/Manager authority. Confirmation modal states that the decision creates an audited inventory effect.

---

# 11. Marketplaces and Listing Mapping

Marketplace Connections screen contains one card per provider:

- Shopee;
- Lazada;
- TikTok Shop.

Each shows:

- Connected / Needs Attention / Disconnected;
- authorized shop/store display name;
- last sync/reconciliation;
- number of listings/orders synchronized if useful;
- `Read-only` security badge;
- reconnect/manage mapping actions.

Always show an explanatory line:

> This integration reads marketplace data and updates this application's internal records. V1 does not modify marketplace listings, prices, stock, or orders.

## Mapping table

Columns:

- Channel;
- Marketplace Listing;
- Seller SKU;
- External/provider ID;
- Suggested Internal Match;
- Match Type/Confidence;
- Mapping Status;
- Action.

Exact unique Seller SKU matches may be labeled `Exact SKU Match` and offered for bulk confirmation depending DG-010.

Permanent confirmed mapping is provider-ID based. Fuzzy/name-only matching never auto-confirms.

### Visual reference

![Marketplace Mapping](docs/frontend/mockups/marketplace-mapping-screen.png)

---

# 12. POS

POS remains a focused fast workflow, not the main application shell.

- product/SKU search;
- image/name/Retail price/Technician price/available stock;
- explicit Retail or Technician price-tier selection for permitted physical sales (planned for Sprint 3; no implementation in this amendment);
- Technician selection does not require Manager approval merely for that selection in V1;
- cart with quantity;
- optional authorized fixed-PHP monetary per-unit line discount, kept separate from price-tier selection; Owner/Manager may apply it, Cashier may not; percentage and Order-level discounts are not supported;
- Physical Store POS payment terms: `PAY_NOW` only. `COD` and `CREDIT_AR` are not available in POS;
- actual applied Payment recording using `CASH`, `GCASH`, `MAYA`, `BANK_TRANSFER`, or `CARD` when money is received;
- for cash, show Tendered and Change as checkout interaction values only; Payment amount remains the amount applied to the Order and tender/change are not persisted in V1;
- PAY_NOW requires sufficient confirmed applied payment and the completed Physical Store sale must show derived Outstanding `PHP 0`;
- deferred Wholesale collection is handled from the existing Orders workflow, not by broadening Physical Store POS;
- immediate Physical Store handoff is represented as `SALE_FULFILLMENT` in the authoritative transaction;
- show authoritative internal Commerce amounts in PHP;
- do not freeze a complex split-tender/partial-payment screen now, but preserve UI space for partial or multiple Payment records;
- complete sale;
- clear stock/auth/system error mapping.

Do not expose marketplace administration, credential state, or complex analytics inside POS.

---

# 13. Analytics

Analytics is deterministic and supports decisions.

Recommended views:

- revenue/orders over time;
- channel performance;
- pending vs settled marketplace value;
- product/bundle performance;
- inventory availability/stockout risk;
- return/unsellable rates;
- actual marketplace fee/adjustment summaries when provider data exists;
- mapping/sync quality.

Every chart/table states analysis window and last-updated timestamp. Avoid pretending unavailable provider financial fields are zero.

---

# 14. AI Insights

AI is visually differentiated but subordinate to deterministic facts.

UI should:

- show the question/insight;
- display the deterministic metrics that ground the answer where useful;
- distinguish recommendation from authoritative status;
- degrade gracefully when AI is unavailable;
- never expose raw marketplace credentials or unnecessary provider payload data.

---

# 15. Role-Based UI

## Owner

All main navigation + Team/Settings + marketplace connection/security-sensitive controls. Owner retains the full operational Inventory view, may see acquisition cost, Retail price, and Technician price, and may manage approved Catalog pricing.

## Manager

Dashboard, Orders, Returns, POS, Products, Inventory, Marketplaces/mapping, Analytics, AI, permitted Team operations. Security/ownership controls excluded. Manager retains the full operational Inventory view, may see acquisition cost, Retail price, and Technician price, and may manage approved Catalog pricing.

## Cashier

Primarily POS, permitted Orders/history, refund request flow, and limited read-only product/stock lookup. Cashier may see Product name, SKU, image where available, Retail price, Technician price, On Hand, Reserved, Available, and Location label. Cashier may process permitted Physical Store PAY_NOW sales and record supported actual applied Payments, but cannot create or complete CREDIT_AR exposure, apply manual discounts, or create arbitrary negotiated-price Wholesale orders. Cashier cannot see acquisition cost or margin/profit, manage pricing, view StockMovement/StockReservation audit details, receive or adjust stock, administer marketplaces, or arbitrarily mutate inventory.

Backend permissions remain authoritative.

---

# 16. Responsive Strategy

**Desktop-first, responsive.**

Primary optimized viewport: enterprise desktop/laptop, approximately 1280px+.

Tablet:

- collapsible sidebar;
- drawers become fuller-width panels;
- tables may hide lower-priority columns behind detail.

Mobile:

Prioritize operational quick actions:

- dashboard attention list;
- product/stock lookup;
- order lookup;
- return inspection decision;
- notifications.

Do not force dense marketplace mapping or full catalog administration into a compromised mobile layout; provide a clear limited mobile workflow instead.

---

# 17. Accessibility and Enterprise Quality

Target WCAG 2.2 AA behavior for core workflows.

- full keyboard navigation for sidebar, tables, filters, drawers, dialogs;
- visible focus states;
- semantic headings/landmarks;
- labels beyond color;
- sufficient contrast;
- screen-reader names for icon-only buttons;
- confirmation for destructive/high-impact actions;
- reduced-motion friendly transitions;
- meaningful empty/error/loading states;
- dates, currency, quantities formatted consistently for configured locale.

---

# 18. Frontend Architecture Constraints

The UI is presentation/adaptation, not business authority.

- `src/app` remains presentation/entry adapters;
- Server Components may call approved query use cases server-side;
- Server Actions may be used for first-party UI mutations;
- external webhooks remain Route Handlers;
- UI never directly mutates Drizzle/Supabase tables;
- no client-side role/stock/price calculation is authoritative;
- client may render optimistic/non-authoritative state only where the application contract explicitly allows it;
- marketplace tokens/provider secrets never enter frontend code or network responses.

Concrete component-library/table/chart implementation is DG-012 and must be approved before first production UI implementation task. The frozen visual/information architecture must be preserved regardless of library.

---

# 19. Visual References and Authority

Mockups are frozen for **visual direction**, including:

- light enterprise shell;
- sidebar/topbar hierarchy;
- card density;
- large operational tables;
- right-side detail drawers;
- blue primary accent;
- restrained semantic status chips;
- Needs Attention treatment;
- marketplace mapping presentation.

Mockup placeholder copy, logos, dates, currencies, generated names, and any unsupported channel accidentally visible in an illustrative image are not authoritative. This written specification and backend architecture define actual V1 behavior.

---

# 20. Frontend Implementation Definition of Done

A frontend task is complete only when:

- [ ] screen follows frozen navigation/layout hierarchy;
- [ ] business semantics match backend contracts;
- [ ] role visibility is correct but not relied on for security;
- [ ] loading/empty/error/stale states exist;
- [ ] keyboard/focus/accessibility basics pass;
- [ ] marketplace read-only authority is accurately represented;
- [ ] On Hand/Reserved/Available labels are not conflated;
- [ ] unmapped provider items show safe blocking state;
- [ ] responsive behavior is acceptable at target breakpoint(s);
- [ ] no secrets/provider tokens reach client code;
- [ ] visual QA matches the frozen enterprise direction;
- [ ] lint/typecheck/tests/build/architecture checks pass;
- [ ] any proposed deviation is escalated to the architecture owner.

---

# 21. Freeze

This frontend UI/UX baseline is frozen as of **2026-08-20** and is the official reference for V1 frontend implementation.
