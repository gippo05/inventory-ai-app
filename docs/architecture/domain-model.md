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

StockMovement: immutable physical history (`STOCK_RECEIVED`, `SALE_SHIPMENT`, `RETURN_RESTOCK`, `DAMAGE`, adjustments).

## Commerce
Order, OrderItem, Payment/Settlement, MarketplaceFeeLine.

Order is channel-neutral: Physical Store, Wholesale, Shopee, Lazada, TikTok Shop.

OrderItem snapshots internal target, quantity, selected price tier and configured/applied tier base price for internal physical sales, separate discounts, final unit/line amount, cost basis, and provider line IDs when applicable.

## Marketplace
MarketplaceConnection binds Business to an authorized provider shop/account.

MarketplaceListingMapping binds MarketplaceConnection + provider-issued item/SKU/model identity to internal Product or Bundle.

Seller SKU is a high-confidence bootstrap signal and may be used for exact-match suggestions. Permanent confirmed identity is provider-ID based.

Unmapped imported lines cannot reserve or mutate inventory.

## Returns
Refund and Return are distinct. Provider return events track state; sellable inventory changes only after physical receipt + human inspection.
