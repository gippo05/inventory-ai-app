-- Sprint 4G: close the remaining direct SQL holes around Inventory state and
-- shared transactional audit records. This is intentionally forward-only and
-- preserves the existing command contracts and caller-owned transactions.

create or replace function public.sprint_4g_inventory_operation_allowed(target_business uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public, auth, pg_temp
as $$
declare
  operation text := current_setting('request.inventory_internal_operation', true);
  sales_operation text := current_setting('request.sales_internal_operation', true);
begin
  -- The owner role is used by local fixture/bootstrap cleanup. The protected
  -- application boundary is inventory_app after SET LOCAL ROLE.
  if current_setting('role', true) <> 'inventory_app' then return true; end if;

  if operation in ('inventory.receive-stock', 'inventory.adjust-stock') then
    return public.current_user_has_any_business_role(
      target_business, array['OWNER', 'MANAGER']::public.business_membership_role[]
    );
  end if;

  if operation in (
    'inventory.fulfill-available', 'inventory.reserve',
    'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
  ) then
    return public.current_user_has_any_business_role(
      target_business, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    );
  end if;

  if operation in (
    'inventory.reserve-wholesale', 'inventory.fulfill-wholesale-reservation',
    'inventory.release-wholesale-reservation'
  ) then
    return public.current_user_has_any_business_role(
      target_business, array['OWNER', 'MANAGER']::public.business_membership_role[]
    );
  end if;

  if operation = 'inventory.restock-returned'
     and sales_operation = 'sales.inspect-return' then
    return public.current_user_has_any_business_role(
      target_business, array['OWNER', 'MANAGER']::public.business_membership_role[]
    );
  end if;

  return false;
end;
$$;

create or replace function public.sprint_4g_audit_operation_allowed(
  target_business uuid,
  target_namespace text
)
returns boolean
language plpgsql
stable
security definer
set search_path = public, auth, pg_temp
as $$
declare
  sales_operation text := current_setting('request.sales_internal_operation', true);
  inventory_operation text := current_setting('request.inventory_internal_operation', true);
begin
  if current_setting('role', true) <> 'inventory_app' then return true; end if;

  if target_namespace = sales_operation and sales_operation in (
    'sales.complete-physical-sale', 'sales.create-wholesale-order',
    'sales.fulfill-wholesale-order', 'sales.cancel-wholesale-order',
    'sales.record-order-payment', 'sales.create-return', 'sales.receive-return',
    'sales.inspect-return', 'sales.request-refund', 'sales.approve-refund',
    'sales.reject-refund'
  ) then
    if sales_operation in (
      'sales.create-wholesale-order', 'sales.fulfill-wholesale-order',
      'sales.cancel-wholesale-order', 'sales.record-order-payment',
      'sales.inspect-return', 'sales.approve-refund', 'sales.reject-refund'
    ) then
      return public.current_user_has_any_business_role(
        target_business, array['OWNER', 'MANAGER']::public.business_membership_role[]
      );
    end if;
    return public.current_user_has_any_business_role(
      target_business, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    );
  end if;

  if target_namespace = inventory_operation and inventory_operation in (
    'inventory.receive-stock', 'inventory.adjust-stock',
    'inventory.fulfill-available', 'inventory.reserve',
    'inventory.reserve-bundle', 'inventory.release', 'inventory.consume',
    'inventory.reserve-wholesale', 'inventory.fulfill-wholesale-reservation',
    'inventory.release-wholesale-reservation'
  ) then
    return public.sprint_4g_inventory_operation_allowed(target_business);
  end if;

  return false;
end;
$$;

-- Existing permissive Sprint 2 policies remain in place for compatibility;
-- this restrictive layer prevents a direct Manager/Owner SQL write from
-- bypassing the operation-specific server boundary.
create policy idempotency_records_4g_boundary
  on public.idempotency_records as restrictive for insert to inventory_app
  with check (
    actor_id = auth.uid()
    and public.sprint_4g_audit_operation_allowed(business_id, operation_namespace)
  );

create policy idempotency_records_4g_update_boundary
  on public.idempotency_records as restrictive for update to inventory_app
  using (
    actor_id = auth.uid()
    and public.sprint_4g_audit_operation_allowed(business_id, operation_namespace)
  )
  with check (
    actor_id = auth.uid()
    and public.sprint_4g_audit_operation_allowed(business_id, operation_namespace)
  );

create policy outbox_events_4g_boundary
  on public.outbox_events as restrictive for insert to inventory_app
  with check (
    actor_id = auth.uid()
    and public.sprint_4g_audit_operation_allowed(business_id, operation_namespace)
  );

create function public.guard_inventory_position_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if current_setting('role', true) <> 'inventory_app' then return new; end if;
  if not public.sprint_4g_inventory_operation_allowed(new.business_id) then
    raise exception using errcode = '42501', message = 'Inventory position operation is not authorized';
  end if;

  if tg_op = 'UPDATE' and (
    new.id is distinct from old.id
    or new.business_id is distinct from old.business_id
    or new.product_id is distinct from old.product_id
    or new.location_id is distinct from old.location_id
  ) then
    raise exception using errcode = '23514', message = 'Inventory position identity is immutable';
  end if;

  if tg_op = 'INSERT' and (new.on_hand_quantity <> 0 or new.reserved_quantity <> 0) then
    raise exception using errcode = '23514', message = 'Inventory positions must start empty';
  end if;
  return new;
end;
$$;

create trigger inventory_positions_guard_4g
  before insert or update on public.inventory_positions
  for each row execute function public.guard_inventory_position_4g();

create function public.check_inventory_position_movement_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if current_setting('role', true) <> 'inventory_app'
     or new.on_hand_quantity = old.on_hand_quantity then
    return null;
  end if;

  -- The movement must have been created by this transaction. A historical
  -- movement with coincidentally equal quantities is not evidence for a new
  -- OnHand gain/loss.
  if not exists (
    select 1
      from public.stock_movements m
     where m.business_id = new.business_id
       and m.inventory_position_id = new.id
       and m.product_id = new.product_id
       and m.location_id = new.location_id
       and m.quantity_delta = new.on_hand_quantity - old.on_hand_quantity
       and m.on_hand_before = old.on_hand_quantity
       and m.on_hand_after = new.on_hand_quantity
       and m.reserved_after = new.reserved_quantity
       and m.available_after = new.on_hand_quantity - new.reserved_quantity
       and m.xmin::text = (pg_current_xact_id()::text::numeric % 4294967296)::text
  ) then
    raise exception using errcode = '23514', message = 'Inventory OnHand change lacks an exact current StockMovement';
  end if;
  return null;
end;
$$;

create constraint trigger inventory_positions_movement_complete_4g
  after update on public.inventory_positions
  deferrable initially deferred
  for each row execute function public.check_inventory_position_movement_4g();

create function public.guard_stock_movement_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  position public.inventory_positions%rowtype;
  operation text := current_setting('request.inventory_internal_operation', true);
  sales_operation text := current_setting('request.sales_internal_operation', true);
begin
  if current_setting('role', true) <> 'inventory_app' then return new; end if;

  -- Let the existing exact composite foreign keys report malformed Product,
  -- Location, or Position identities with their established 23503 contract.
  select * into position
    from public.inventory_positions
   where id = new.inventory_position_id and business_id = new.business_id;
  if not found or position.product_id is distinct from new.product_id
     or position.location_id is distinct from new.location_id then
    return new;
  end if;

  if not public.sprint_4g_inventory_operation_allowed(new.business_id)
     or new.actor_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'Stock movement operation is not authorized';
  end if;

  if operation = 'inventory.receive-stock' and new.movement_type <> 'STOCK_RECEIVED' then
    raise exception using errcode = '42501', message = 'ReceiveStock may only append received stock';
  elsif operation = 'inventory.adjust-stock'
    and new.movement_type not in ('ADJUSTMENT_GAIN', 'ADJUSTMENT_LOSS') then
    raise exception using errcode = '42501', message = 'AdjustStock may only append adjustments';
  elsif operation = 'inventory.fulfill-available' and new.movement_type <> 'SALE_FULFILLMENT' then
    raise exception using errcode = '42501', message = 'Available fulfillment may only append fulfillment';
  elsif operation = 'inventory.consume' and new.movement_type <> 'SALE_SHIPMENT' then
    raise exception using errcode = '42501', message = 'Reservation consumption may only append shipment';
  elsif operation = 'inventory.fulfill-wholesale-reservation' and new.movement_type <> 'SALE_SHIPMENT' then
    raise exception using errcode = '42501', message = 'Wholesale fulfillment may only append shipment';
  elsif operation = 'inventory.restock-returned'
    and (sales_operation <> 'sales.inspect-return' or new.movement_type <> 'RETURN_RESTOCK') then
    raise exception using errcode = '42501', message = 'Return restock requires the inspection operation';
  elsif operation in (
    'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release',
    'inventory.reserve-wholesale', 'inventory.release-wholesale-reservation'
  ) then
    raise exception using errcode = '42501', message = 'Reservation operations cannot append physical movements';
  end if;

  if new.on_hand_after <> new.on_hand_before + new.quantity_delta
     or new.available_after <> new.on_hand_after - new.reserved_after then
    raise exception using errcode = '23514', message = 'StockMovement quantities do not describe the physical transition';
  end if;
  return new;
end;
$$;

create trigger stock_movements_guard_4g
  before insert on public.stock_movements
  for each row execute function public.guard_stock_movement_4g();

create function public.check_stock_movement_position_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if current_setting('role', true) <> 'inventory_app' then return null; end if;
  if not exists (
    select 1
      from public.inventory_positions p
     where p.id = new.inventory_position_id
       and p.business_id = new.business_id
       and p.xmin::text = (pg_current_xact_id()::text::numeric % 4294967296)::text
  ) then
    raise exception using errcode = '23514', message = 'StockMovement requires a same-transaction Inventory position transition';
  end if;
  return null;
end;
$$;

create constraint trigger stock_movements_position_complete_4g
  after insert on public.stock_movements
  deferrable initially deferred
  for each row execute function public.check_stock_movement_position_4g();

revoke all on function public.sprint_4g_inventory_operation_allowed(uuid) from public, anon, authenticated, inventory_app;
revoke all on function public.sprint_4g_audit_operation_allowed(uuid, text) from public, anon, authenticated;
grant execute on function public.sprint_4g_audit_operation_allowed(uuid, text) to inventory_app;
revoke all on function public.guard_inventory_position_4g() from public, anon, authenticated, inventory_app;
revoke all on function public.check_inventory_position_movement_4g() from public, anon, authenticated, inventory_app;
revoke all on function public.guard_stock_movement_4g() from public, anon, authenticated, inventory_app;
revoke all on function public.check_stock_movement_position_4g() from public, anon, authenticated, inventory_app;

comment on function public.check_inventory_position_movement_4g() is
  'Sprint 4G: every application OnHand transition requires an exact same-transaction StockMovement.';
comment on function public.check_stock_movement_position_4g() is
  'Sprint 4G: a physical StockMovement requires a same-transaction Inventory position transition.';
