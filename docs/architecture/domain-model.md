# Domain Model - Frozen V1

## Organization
Business, BusinessMembership, Location.

## Catalog
Product; ProductImage; Bundle; BundleComponent.

Product owns internal SKU, name/category/status, current acquisition/capital cost, and current RETAIL and TECHNICIAN physical selling prices. Product does not own inventory quantity.

Bundle is a virtual sellable composed of Product quantities; its available count is derived from component Available inventory.

## Inventory
InventoryPosition: `onHandQuantity`, `reservedQuantity`, derived `availableQuantity`.

StockReservation: source order/line commitment. Reservation creation/release is auditable but not a physical StockMovement.

StockMovement: immutable physical history (`STOCK_RECEIVED`, `SALE_FULFILLMENT`, `SALE_SHIPMENT`, `RETURN_RESTOCK`, `DAMAGE`, adjustments). `SALE_FULFILLMENT` is for immediate/internal Physical Store handoff; `SALE_SHIPMENT` is for previously reserved shipment-based fulfillment.

## Commerce
Order, OrderItem, Payment, PaymentMethod, PaymentTerms/SettlementMode, MarketplaceSettlement, MarketplaceFeeLine.

Order represents what the business sold and what is owed. Authoritative persisted payment facts are `totalAmount` and actual recorded `Payment` records. `paidAmount = sum of valid recorded Payments`; `outstandingAmount = totalAmount - paidAmount`; and `paymentStatus` is derived as `UNPAID`, `PARTIALLY_PAID`, or `PAID`. Derived read models/caches may expose these values but they are not independent authoritative sources, and an applied Payment must not create a negative outstanding balance.

Payment represents the amount of actual money applied to the Order, not raw cash tendered. V1 PaymentMethods are `CASH`, `GCASH`, `MAYA`, `BANK_TRANSFER`, and `CARD`. PaymentTerms/SettlementMode represents when payment is expected: `PAY_NOW`, `COD`, or `CREDIT_AR`. COD and CREDIT_AR are not PaymentMethods and do not create fake Payments. Deferred collection creates an actual later Payment using a supported method. Partial and multiple Payments remain representable; one Payment per Order is not a permanent invariant. POS tendered/change values are interaction facts only and are not persisted in V1.

V1 Accounts Receivable is limited to deferred terms, outstanding-balance tracking, later Payments, and unpaid/partially-paid/paid state when required. It excludes credit-management and accounting subsystems.

Order is channel-neutral: Physical Store, Wholesale, Shopee, Lazada, TikTok Shop.

OrderItem snapshots target type/identity, name/SKU, quantity, applicable selected price tier, `baseUnitPrice`, `manualDiscountPerUnit`, `finalUnitPrice`, `lineTotal`, cost basis, and provider line IDs when applicable. Physical Store uses `RETAIL` or `TECHNICIAN`; Wholesale uses `selectedPriceTier = null`/not applicable and an explicitly negotiated per-unit PHP base price. V1 manual discounts are line-level, per-unit, fixed PHP Money with `0 <= manualDiscountPerUnit <= baseUnitPrice`; no arbitrary Order-level or percentage discount is supported.

Wholesale fulfillment is a minimal independent lifecycle: `RESERVED`, `FULFILLED`, or `CANCELLED`. RESERVED creates a reservation without reducing On Hand; FULFILLED consumes the reservation, reduces On Hand, and creates `SALE_SHIPMENT`; CANCELLED releases only an unfulfilled reservation and creates no physical stock-out movement. Payment status and fulfillment status remain separate dimensions.

## Marketplace
MarketplaceConnection binds Business to an authorized provider shop/account.

MarketplaceListingMapping binds MarketplaceConnection + provider-issued item/SKU/model identity to internal Product or Bundle.

Seller SKU is a high-confidence bootstrap signal and may be used for exact-match suggestions. Permanent confirmed identity is provider-ID based.

Unmapped imported lines cannot reserve or mutate inventory.

## Money and business currency

Internal authoritative Commerce money uses PHP in V1: acquisition cost, Retail/Technician and wholesale pricing, discounts, Order and OrderItem amounts, Payments, outstanding balances, and later refunds. `Money` remains currency-aware with bigint minor units, explicit ISO currency, exact same-currency arithmetic, and no floating-point authoritative amounts, implicit rounding, FX, or conversion. A future multi-currency model requires a separate approved decision. Marketplace provider-owned values remain read-only and are never silently converted.

## Returns
Refund and Return are distinct. Provider return events track state; sellable inventory changes only after physical receipt + human inspection.
