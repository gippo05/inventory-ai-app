-- Sprint 2 Cashier data-exposure remediation.
-- Browser-authenticated sessions use application projections, not these base
-- tables. Keep the trusted server runtime as the only reader of inventory
-- quantities, movement/reservation history, catalog cost, and price history.

revoke all on public.products,
  public.product_images,
  public.catalog_price_history,
  public.inventory_positions,
  public.stock_movements,
  public.stock_reservations
from authenticated;

alter policy products_select_active_member
  on public.products to inventory_app;
alter policy product_images_select_active_member
  on public.product_images to inventory_app;
alter policy catalog_price_history_select_active_member
  on public.catalog_price_history to inventory_app;
alter policy inventory_positions_select_active_member
  on public.inventory_positions to inventory_app;
alter policy stock_movements_select_active_member
  on public.stock_movements to inventory_app;
alter policy stock_reservations_select_active_member
  on public.stock_reservations to inventory_app;

comment on table public.products is
  'Catalog-owned physical sellable definitions; browser-authenticated sessions must use the trusted application projection.';
comment on table public.catalog_price_history is
  'Append-only internal Catalog cost and default/store price history; readable only through the trusted application runtime.';
comment on table public.inventory_positions is
  'Inventory quantities; readable only through the trusted application runtime.';
comment on table public.stock_movements is
  'Immutable Inventory movement history; readable only through the trusted application runtime.';
comment on table public.stock_reservations is
  'Inventory reservations and source identity; readable only through the trusted application runtime.';
