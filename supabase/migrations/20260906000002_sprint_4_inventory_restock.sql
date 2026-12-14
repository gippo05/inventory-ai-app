-- Sprint 4: Inventory owns the restock effect in the caller's inspection transaction.
alter table public.stock_movements
  add column source_return_id uuid,
  add column source_return_item_id uuid,
  add column source_order_id uuid,
  add column source_order_item_id uuid,
  add column historical_bundle_source text;

alter table public.stock_movements
  add constraint stock_movements_source_return_business_fk
    foreign key (source_return_id, business_id)
    references public.returns(id, business_id) on delete restrict,
  add constraint stock_movements_source_return_item_business_fk
    foreign key (source_return_item_id, business_id)
    references public.return_items(id, business_id) on delete restrict,
  add constraint stock_movements_source_order_business_fk
    foreign key (source_order_id, business_id)
    references public.orders(id, business_id) on delete restrict,
  add constraint stock_movements_source_order_item_business_fk
    foreign key (source_order_item_id, business_id)
    references public.order_items(id, business_id) on delete restrict;

alter table public.stock_movements add constraint stock_movements_return_source_shape check (
  (movement_type = 'RETURN_RESTOCK' and quantity_delta > 0
    and source_return_id is not null and source_return_item_id is not null
    and source_order_id is not null and source_order_item_id is not null
    and (historical_bundle_source is null or historical_bundle_source in ('ORDER_ITEM_SNAPSHOT','LEGACY_SALE_MOVEMENTS'))
    and on_hand_after = on_hand_before + quantity_delta
    and available_after = on_hand_after - reserved_after)
  or (movement_type <> 'RETURN_RESTOCK'
    and source_return_id is null and source_return_item_id is null
    and source_order_id is null and source_order_item_id is null and historical_bundle_source is null)
);
create unique index stock_movements_return_item_product_key
  on public.stock_movements(business_id, source_return_item_id, product_id)
  where movement_type = 'RETURN_RESTOCK';

-- Existing permissive policies cannot grant a Cashier restock through a forged
-- consume/fulfillment marker. Browser roles already have no Inventory write ACL.
create policy stock_movements_return_restock_boundary on public.stock_movements
  as restrictive for insert to inventory_app with check (
    movement_type <> 'RETURN_RESTOCK' or (
      current_setting('request.inventory_internal_operation', true) = 'inventory.restock-returned'
      and current_setting('request.sales_internal_operation', true) = 'sales.inspect-return'
      and actor_id = auth.uid()
      and public.current_user_has_any_business_role(business_id, array['OWNER','MANAGER']::public.business_membership_role[])
    )
  );

create function public.guard_return_restock_movement() returns trigger
language plpgsql security definer set search_path = public, auth, pg_temp as $$
declare
  item public.return_items%rowtype;
  original public.order_items%rowtype;
  expected_quantity numeric;
  position public.inventory_positions%rowtype;
begin
  if new.movement_type <> 'RETURN_RESTOCK' then return new; end if;
  if current_setting('request.inventory_internal_operation', true) is distinct from 'inventory.restock-returned'
    or current_setting('request.sales_internal_operation', true) is distinct from 'sales.inspect-return'
    or new.actor_id is distinct from auth.uid()
    or not public.current_user_has_any_business_role(new.business_id, array['OWNER','MANAGER']::public.business_membership_role[]) then
    raise exception using errcode = '42501', message = 'Return restock requires an authorized inspection';
  end if;
  select * into item from public.return_items where id = new.source_return_item_id for update;
  if not found or item.business_id <> new.business_id or item.location_id <> new.location_id
    or item.return_id <> new.source_return_id or item.order_id <> new.source_order_id
    or item.order_item_id <> new.source_order_item_id or item.state <> 'INSPECTED'
    or item.sellable_quantity <= 0 or item.inspected_by is distinct from auth.uid()
    or item.historical_bundle_source is distinct from new.historical_bundle_source then
    raise exception using errcode = '23514', message = 'Return restock source does not match inspection';
  end if;
  select * into original from public.order_items where id = item.order_item_id and business_id = item.business_id;
  if original.target_type = 'PRODUCT' then
    if original.target_id <> new.product_id or new.historical_bundle_source is not null then
      raise exception using errcode = '23514', message = 'Return restock Product does not match original sale';
    end if;
    expected_quantity := item.sellable_quantity;
  else
    select sum((component->>'requiredQuantity')::numeric) * item.sellable_quantity
      into expected_quantity from jsonb_array_elements(item.historical_components_snapshot) component
      where component->>'productId' = new.product_id::text;
  end if;
  if expected_quantity is null or expected_quantity <> new.quantity_delta then
    raise exception using errcode = '23514', message = 'Return restock quantity does not match historical inspection';
  end if;
  select * into position from public.inventory_positions where id = new.inventory_position_id for update;
  if not found or position.business_id <> new.business_id or position.location_id <> new.location_id
    or position.product_id <> new.product_id or position.on_hand_quantity <> new.on_hand_after
    or position.reserved_quantity <> new.reserved_after then
    raise exception using errcode = '23514', message = 'Return restock must match persisted Inventory position';
  end if;
  return new;
end;
$$;
create trigger stock_movements_guard_return_restock before insert on public.stock_movements
  for each row execute function public.guard_return_restock_movement();

-- A saved inspection must have the complete exact Product movement set at commit.
-- This permits Sales to persist INSPECTED before invoking the Inventory writer.
create function public.check_return_inspection_restock_complete() returns trigger
language plpgsql security definer set search_path = public, auth, pg_temp as $$
declare
  item public.return_items%rowtype;
  original public.order_items%rowtype;
  expected_count bigint;
  actual_count bigint;
begin
  select * into item from public.return_items where id = new.id;
  if not found or item.state <> 'INSPECTED' then return null; end if;
  select * into original from public.order_items where id = item.order_item_id;
  if item.sellable_quantity = 0 then expected_count := 0;
  elsif original.target_type = 'PRODUCT' then expected_count := 1;
  else
    if item.historical_components_snapshot is null or jsonb_array_length(item.historical_components_snapshot) = 0 then
      raise exception using errcode = '23514', message = 'HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE';
    end if;
    select count(distinct c->>'productId') into expected_count
      from jsonb_array_elements(item.historical_components_snapshot) c;
  end if;
  select count(*) into actual_count from public.stock_movements
    where source_return_item_id = item.id and movement_type = 'RETURN_RESTOCK';
  if actual_count <> expected_count then
    raise exception using errcode = '23514', message = 'Inspected sellable quantity requires complete Inventory restock';
  end if;
  return null;
end;
$$;
create constraint trigger return_items_restock_complete after insert or update on public.return_items
  deferrable initially deferred for each row execute function public.check_return_inspection_restock_complete();

-- Require every quantity change performed through the Return marker to retain
-- Reserved and have an exact linked restock movement before commit.
create function public.guard_return_position_change() returns trigger
language plpgsql security definer set search_path = public, auth, pg_temp as $$
begin
  if current_setting('request.inventory_internal_operation', true) = 'inventory.restock-returned' then
    if current_setting('request.sales_internal_operation', true) is distinct from 'sales.inspect-return'
      or not public.current_user_has_any_business_role(new.business_id, array['OWNER','MANAGER']::public.business_membership_role[]) then
      raise exception using errcode = '42501', message = 'Return stock requires inspection authority';
    end if;
    if tg_op = 'INSERT' and (new.on_hand_quantity <> 0 or new.reserved_quantity <> 0) then
      raise exception using errcode = '23514', message = 'Return position must start empty';
    elsif tg_op = 'UPDATE' and (new.reserved_quantity <> old.reserved_quantity or new.on_hand_quantity <= old.on_hand_quantity) then
      raise exception using errcode = '23514', message = 'Return restock must increase OnHand and preserve Reserved';
    end if;
  end if;
  return new;
end;
$$;
create trigger inventory_positions_guard_return before insert or update on public.inventory_positions
  for each row execute function public.guard_return_position_change();

create function public.check_return_position_movement() returns trigger
language plpgsql security definer set search_path = public, auth, pg_temp as $$
begin
  if not exists (
    select 1 from public.stock_movements m where m.inventory_position_id = new.id
      and m.movement_type = 'RETURN_RESTOCK' and m.on_hand_before = old.on_hand_quantity
      and m.on_hand_after = new.on_hand_quantity and m.reserved_after = new.reserved_quantity
      -- Require the movement to have been inserted in this transaction. An old
      -- movement with coincidentally equal quantities cannot justify a new gain.
      and m.xmin::text = (pg_current_xact_id()::text::numeric % 4294967296)::text
  ) then
    raise exception using errcode = '23514', message = 'Return Inventory increase lacks matching restock movement';
  end if;
  return null;
end;
$$;
create constraint trigger inventory_positions_return_movement_complete after update on public.inventory_positions
  deferrable initially deferred for each row
  when (current_setting('request.inventory_internal_operation', true) = 'inventory.restock-returned')
  execute function public.check_return_position_movement();

-- POS Bundle snapshots are captured prospectively. Existing immutable history
-- stays untouched; legacy reconstruction is governed by the Sales Return guard.
alter policy order_items_insert_sales_operation on public.order_items with check (
  current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
  and selected_price_tier is not null and created_at is not null
  and ((target_type = 'PRODUCT' and bundle_components_snapshot is null)
    or (target_type = 'BUNDLE' and bundle_components_snapshot is not null
      and jsonb_typeof(bundle_components_snapshot) = 'array' and jsonb_array_length(bundle_components_snapshot) > 0))
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER','CASHIER']::public.business_membership_role[])
  and exists (select 1 from public.orders where orders.id = order_items.order_id
    and orders.business_id = order_items.business_id and orders.channel = 'PHYSICAL_STORE'
    and orders.fulfillment_status = 'FULFILLED')
  and (manual_discount_per_unit_minor = 0
    or public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]))
);

create function public.guard_sale_bundle_snapshot() returns trigger
language plpgsql security definer set search_path = public, auth, pg_temp as $$
declare component jsonb; previous_product_id text;
begin
  if new.bundle_components_snapshot is null then
    if new.target_type = 'BUNDLE' and current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale' then
      raise exception using errcode = '23514', message = 'Future Bundle sales require historical composition';
    end if;
    return new;
  end if;
  if new.target_type <> 'BUNDLE' or jsonb_typeof(new.bundle_components_snapshot) <> 'array'
    or jsonb_array_length(new.bundle_components_snapshot) = 0 then
    raise exception using errcode = '23514', message = 'Invalid historical Bundle composition';
  end if;
  for component in select value from jsonb_array_elements(new.bundle_components_snapshot) loop
    if component->'productId' is distinct from to_jsonb(component->>'productId')
      or component->'requiredQuantity' is distinct from to_jsonb(component->>'requiredQuantity')
      or component->>'productId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or component->>'requiredQuantity' is null or component->>'requiredQuantity' !~ '^[1-9][0-9]*$'
      or (component->>'requiredQuantity')::numeric > 9223372036854775807
      or (previous_product_id is not null and component->>'productId' <= previous_product_id)
      or not exists (select 1 from public.products where id = (component->>'productId')::uuid and business_id = new.business_id)
      or not exists (select 1 from public.bundle_components bc
        where bc.business_id = new.business_id and bc.bundle_id = new.target_id
          and bc.product_id = (component->>'productId')::uuid
          and bc.required_quantity::text = component->>'requiredQuantity') then
      raise exception using errcode = '23514', message = 'Invalid historical Bundle Product quantity';
    end if;
    previous_product_id := component->>'productId';
  end loop;
  if (select count(*) from jsonb_array_elements(new.bundle_components_snapshot)) <>
    (select count(distinct value->>'productId') from jsonb_array_elements(new.bundle_components_snapshot)) then
    raise exception using errcode = '23514', message = 'Duplicate historical Bundle Product';
  end if;
  if (select count(*) from public.bundle_components where business_id = new.business_id and bundle_id = new.target_id) <>
     jsonb_array_length(new.bundle_components_snapshot) then
    raise exception using errcode = '23514', message = 'Historical Bundle composition does not match Catalog sale composition';
  end if;
  return new;
end;
$$;
create trigger order_items_guard_sale_bundle_snapshot before insert on public.order_items
  for each row execute function public.guard_sale_bundle_snapshot();

revoke all on function public.guard_return_restock_movement() from public,anon,authenticated,inventory_app;
revoke all on function public.check_return_inspection_restock_complete() from public,anon,authenticated,inventory_app;
revoke all on function public.guard_return_position_change() from public,anon,authenticated,inventory_app;
revoke all on function public.check_return_position_movement() from public,anon,authenticated,inventory_app;
revoke all on function public.guard_sale_bundle_snapshot() from public,anon,authenticated,inventory_app;
