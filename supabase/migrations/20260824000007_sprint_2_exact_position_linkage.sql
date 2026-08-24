-- Enforce that inventory audit rows identify the exact Product x Location
-- position they describe. Existing tenant/product/location checks remain in
-- place; this composite relationship closes the forged-position gap.

alter table public.inventory_positions
  add constraint inventory_positions_exact_identity_key
  unique (id, business_id, product_id, location_id);

alter table public.stock_movements
  add constraint stock_movements_exact_position_identity_fk
  foreign key (inventory_position_id, business_id, product_id, location_id)
  references public.inventory_positions (id, business_id, product_id, location_id)
  on delete restrict;

alter table public.stock_reservations
  add constraint stock_reservations_exact_position_identity_fk
  foreign key (inventory_position_id, business_id, product_id, location_id)
  references public.inventory_positions (id, business_id, product_id, location_id)
  on delete restrict;
