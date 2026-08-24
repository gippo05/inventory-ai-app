# Sprint 3 - Commerce Core: POS, Wholesale & Order Pricing

Status: **Frozen V1 delivery baseline**  
Freeze date: **2026-08-20**

## Goal

Unified Order/OrderItem, Physical Store/Wholesale channels, CompletePhysicalSale, Retail/Technician price selection, separate discounts, bundle sale expansion, history/detail, POS/Orders UI, transaction/idempotency gate.

## Frozen pricing contract

- Catalog provides the current independently configured **RETAIL** and **TECHNICIAN** selling-price definitions for each Product/Bundle. Retail is the normal/default physical-store customer price; Technician is intended for technicians/trade customers and is not a fixed Retail formula or generic discount.
- Acquisition/capital/unit cost is separate from selling-price tiers. Retail and Technician changes remain historically traceable.
- During a permitted physical sale, Cashier may explicitly select either Retail or Technician. No Manager approval is required merely to select Technician in V1.
- The completed OrderItem snapshots the selected price tier, configured/applied tier base price, separate manual discount if any, and final unit/line amount. A Technician transaction is not represented as a Retail price reduced by a manual discount.
- Wholesale remains a separate Commerce channel/workflow and is not silently equivalent to Technician pricing. Marketplace listed prices remain provider-owned observed/read-only data separate from internal prices.

## Cashier operational projection

Cashier's read-only lookup may show Product name, SKU, image where available, Retail price, Technician price, On Hand, Reserved, Available, and Location label. It must hide acquisition cost, margin/profit, StockMovement audit/history, and StockReservation source/history/details. Cashier cannot receive stock, adjust stock, or arbitrarily mutate inventory.

No Technician pricing implementation is authorized in Sprint 2; Sprint 2 inventory semantics remain unchanged.

## Completion rule

All tasks must satisfy the frozen Definition of Done. Architecture changes discovered during execution require explicit architecture-owner decision.

## Frontend

Any UI implemented in this sprint must follow `FRONTEND-UI-SPEC-FROZEN.md`. Backend authorization/business rules remain authoritative regardless of UI visibility.
