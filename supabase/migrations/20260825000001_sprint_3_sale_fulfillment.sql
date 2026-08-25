-- Sprint 3B immediate Physical Store fulfillment movement and authorization
-- boundary. This is a forward-only extension of the Sprint 2 vocabulary.

alter table public.stock_movements
  alter column movement_type type text
  using movement_type::text;

drop type public.stock_movement_type;
create type public.stock_movement_type as enum (
  'STOCK_RECEIVED',
  'ADJUSTMENT_GAIN',
  'ADJUSTMENT_LOSS',
  'DAMAGE',
  'SALE_SHIPMENT',
  'SALE_FULFILLMENT'
);

alter table public.stock_movements
  alter column movement_type type public.stock_movement_type
  using movement_type::public.stock_movement_type;

grant usage on type public.stock_movement_type to inventory_app;

alter policy inventory_positions_insert_manager_or_owner
  on public.inventory_positions
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) = 'inventory.fulfill-available'
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy inventory_positions_update_manager_or_owner
  on public.inventory_positions
  using (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.fulfill-available',
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  )
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.fulfill-available',
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy stock_movements_insert_manager_or_owner
  on public.stock_movements
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) = 'inventory.fulfill-available'
      and movement_type = 'SALE_FULFILLMENT'::public.stock_movement_type
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
    or (
      current_setting('request.inventory_internal_operation', true) = 'inventory.consume'
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );
