-- Sprint 3F authoritative Wholesale workflow.
--
-- This is intentionally forward-only. The accepted Sprint 3 Sales migrations
-- remain unchanged; this migration adds the Wholesale insertion boundary and
-- the two legal RESERVED lifecycle transitions.

alter table public.order_items
  add column bundle_components_snapshot jsonb;

alter table public.order_items
  add constraint order_items_bundle_snapshot_type check (
    bundle_components_snapshot is null
    or jsonb_typeof(bundle_components_snapshot) = 'array'
  );

comment on column public.order_items.bundle_components_snapshot is
  'Immutable virtual-bundle component composition captured when the order line was created.';

-- Narrow the pre-existing Physical Store policy so its marker cannot be used
-- to insert another channel or an unfinished/partially-paid physical order.
alter policy orders_insert_sales_operation
  on public.orders
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and channel = 'PHYSICAL_STORE'::public.sales_channel
    and payment_terms = 'PAY_NOW'::public.payment_terms
    and fulfillment_status = 'FULFILLED'::public.order_fulfillment_status
    and fulfilled_at is not null
    and created_by = auth.uid()
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
  );

alter policy order_items_insert_sales_operation
  on public.order_items
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and selected_price_tier is not null
    and bundle_components_snapshot is null
    and created_at is not null
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
    and exists (
      select 1
        from public.orders
       where orders.id = order_items.order_id
         and orders.business_id = order_items.business_id
         and orders.channel = 'PHYSICAL_STORE'::public.sales_channel
         and orders.fulfillment_status = 'FULFILLED'::public.order_fulfillment_status
    )
    and (
      manual_discount_per_unit_minor = 0
      or public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
      )
    )
  );

alter policy payments_insert_sales_operation
  on public.payments
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and recorded_by = auth.uid()
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
    and exists (
      select 1
        from public.orders
       where orders.id = payments.order_id
         and orders.business_id = payments.business_id
         and orders.channel = 'PHYSICAL_STORE'::public.sales_channel
         and orders.fulfillment_status = 'FULFILLED'::public.order_fulfillment_status
    )
  );

create or replace function public.guard_wholesale_order_insert()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if new.channel = 'WHOLESALE'::public.sales_channel then
    if current_setting('request.sales_internal_operation', true) <> 'sales.create-wholesale-order'
       or new.fulfillment_status <> 'RESERVED'::public.order_fulfillment_status
       or new.fulfilled_at is not null
       or new.created_by <> auth.uid()
       or not public.current_user_has_any_business_role(
         new.business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
       ) then
      raise exception using errcode = '23514', message = 'Wholesale order insert is not authorized';
    end if;
  end if;
  return new;
end;
$$;

create trigger orders_guard_wholesale_insert
  before insert on public.orders
  for each row execute function public.guard_wholesale_order_insert();

create policy orders_insert_wholesale_operation
  on public.orders for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.create-wholesale-order'
    and channel = 'WHOLESALE'::public.sales_channel
    and fulfillment_status = 'RESERVED'::public.order_fulfillment_status
    and fulfilled_at is null
    and created_by = auth.uid()
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
  );

create or replace function public.guard_wholesale_order_item_insert()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  parent_channel public.sales_channel;
begin
  select channel
    into parent_channel
    from public.orders
   where id = new.order_id
     and business_id = new.business_id;

  if parent_channel = 'WHOLESALE'::public.sales_channel then
    if current_setting('request.sales_internal_operation', true) <> 'sales.create-wholesale-order'
       or new.selected_price_tier is not null
       or not public.current_user_has_any_business_role(
         new.business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
       ) then
      raise exception using errcode = '23514', message = 'Wholesale order item insert is not authorized';
    end if;

    if new.target_type = 'PRODUCT'::public.order_item_target_type
       and new.bundle_components_snapshot is not null then
      raise exception using errcode = '23514', message = 'Product order item has bundle composition';
    end if;
    if new.target_type = 'BUNDLE'::public.order_item_target_type
       and (new.bundle_components_snapshot is null
         or jsonb_typeof(new.bundle_components_snapshot) <> 'array'
         or jsonb_array_length(new.bundle_components_snapshot) = 0) then
      raise exception using errcode = '23514', message = 'Bundle order item is missing composition';
    end if;
  end if;
  return new;
end;
$$;

create trigger order_items_guard_wholesale_insert
  before insert on public.order_items
  for each row execute function public.guard_wholesale_order_item_insert();

create policy order_items_insert_wholesale_operation
  on public.order_items for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.create-wholesale-order'
    and selected_price_tier is null
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    and exists (
      select 1
        from public.orders
       where orders.id = order_items.order_id
         and orders.business_id = order_items.business_id
         and orders.channel = 'WHOLESALE'::public.sales_channel
         and orders.fulfillment_status = 'RESERVED'::public.order_fulfillment_status
    )
    and (
      (
        target_type = 'PRODUCT'::public.order_item_target_type
        and bundle_components_snapshot is null
        and exists (
          select 1
            from public.products
           where products.id = order_items.target_id
             and products.business_id = order_items.business_id
             and products.status = 'ACTIVE'
             and products.archived_at is null
        )
      )
      or (
        target_type = 'BUNDLE'::public.order_item_target_type
        and bundle_components_snapshot is not null
        and jsonb_typeof(bundle_components_snapshot) = 'array'
        and jsonb_array_length(bundle_components_snapshot) > 0
        and exists (
          select 1
            from public.bundles
           where bundles.id = order_items.target_id
             and bundles.business_id = order_items.business_id
             and bundles.status = 'ACTIVE'
             and bundles.archived_at is null
        )
      )
    )
  );

create or replace function public.guard_wholesale_payment_insert()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (
    select 1
      from public.orders
     where orders.id = new.order_id
       and orders.business_id = new.business_id
       and orders.channel = 'WHOLESALE'::public.sales_channel
  ) then
    if current_setting('request.sales_internal_operation', true) <> 'sales.create-wholesale-order'
       or new.recorded_by <> auth.uid()
       or not public.current_user_has_any_business_role(
         new.business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
       ) then
      raise exception using errcode = '23514', message = 'Wholesale payment insert is not authorized';
    end if;
  end if;
  return new;
end;
$$;

create trigger payments_guard_wholesale_insert
  before insert on public.payments
  for each row execute function public.guard_wholesale_payment_insert();

create policy payments_insert_wholesale_operation
  on public.payments for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.create-wholesale-order'
    and recorded_by = auth.uid()
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    and exists (
      select 1
        from public.orders
       where orders.id = payments.order_id
         and orders.business_id = payments.business_id
         and orders.channel = 'WHOLESALE'::public.sales_channel
         and orders.fulfillment_status = 'RESERVED'::public.order_fulfillment_status
    )
  );

-- The lifecycle methods are semantic repository operations. No generic order
-- update policy is exposed; only the two explicit markers may perform these
-- transitions for Owner/Manager actors.
grant update on public.orders to inventory_app;

create policy orders_update_wholesale_lifecycle
  on public.orders for update to inventory_app
  using (
    current_setting('request.sales_internal_operation', true) in (
      'sales.fulfill-wholesale-order', 'sales.cancel-wholesale-order'
    )
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
  )
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    and (
      (
        current_setting('request.sales_internal_operation', true) = 'sales.fulfill-wholesale-order'
        and channel = 'WHOLESALE'::public.sales_channel
        and fulfillment_status = 'FULFILLED'::public.order_fulfillment_status
        and fulfilled_at is not null
      )
      or (
        current_setting('request.sales_internal_operation', true) = 'sales.cancel-wholesale-order'
        and channel = 'WHOLESALE'::public.sales_channel
        and fulfillment_status = 'CANCELLED'::public.order_fulfillment_status
        and fulfilled_at is null
      )
    )
  );

create or replace function public.guard_wholesale_order_transition()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  operation text := current_setting('request.sales_internal_operation', true);
begin
  if operation in ('sales.fulfill-wholesale-order', 'sales.cancel-wholesale-order')
     and old.channel <> 'WHOLESALE'::public.sales_channel then
    raise exception using errcode = '23514', message = 'Only Wholesale orders have this lifecycle';
  end if;

  if old.channel <> 'WHOLESALE'::public.sales_channel then
    return new;
  end if;

  if not public.current_user_has_any_business_role(
    old.business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ) then
    raise exception using errcode = '42501', message = 'Wholesale order transition is not authorized';
  end if;

  if old.id <> new.id
     or old.business_id <> new.business_id
     or old.location_id <> new.location_id
     or old.channel <> new.channel
     or old.payment_terms <> new.payment_terms
     or old.total_amount_minor <> new.total_amount_minor
     or old.total_amount_currency <> new.total_amount_currency
     or old.created_by <> new.created_by
     or old.created_at <> new.created_at then
    raise exception using errcode = '23514', message = 'Wholesale order snapshots are immutable';
  end if;

  if old.fulfillment_status <> 'RESERVED'::public.order_fulfillment_status then
    raise exception using errcode = '23514', message = 'Wholesale order is already terminal';
  end if;

  if operation = 'sales.fulfill-wholesale-order' then
    if new.fulfillment_status <> 'FULFILLED'::public.order_fulfillment_status
       or new.fulfilled_at is null then
      raise exception using errcode = '23514', message = 'Invalid Wholesale fulfillment transition';
    end if;
  elsif operation = 'sales.cancel-wholesale-order' then
    if new.fulfillment_status <> 'CANCELLED'::public.order_fulfillment_status
       or new.fulfilled_at is not null then
      raise exception using errcode = '23514', message = 'Invalid Wholesale cancellation transition';
    end if;
  else
    raise exception using errcode = '23514', message = 'Wholesale order transition marker is invalid';
  end if;

  return new;
end;
$$;

create trigger orders_guard_wholesale_transition
  before update on public.orders
  for each row execute function public.guard_wholesale_order_transition();

-- No update privilege is granted to order_items or payments. These guards
-- make the no-edit rule explicit if a future grant is accidentally widened.
create or replace function public.reject_wholesale_order_item_update()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (
    select 1 from public.orders
     where orders.id = old.order_id
       and orders.business_id = old.business_id
       and orders.channel = 'WHOLESALE'::public.sales_channel
  ) then
    raise exception using errcode = '23514', message = 'Wholesale order items are immutable';
  end if;
  return new;
end;
$$;

create trigger order_items_reject_wholesale_update
  before update on public.order_items
  for each row execute function public.reject_wholesale_order_item_update();

revoke all on function public.guard_wholesale_order_insert() from public, anon, authenticated, inventory_app;
revoke all on function public.guard_wholesale_order_item_insert() from public, anon, authenticated, inventory_app;
revoke all on function public.guard_wholesale_payment_insert() from public, anon, authenticated, inventory_app;
revoke all on function public.guard_wholesale_order_transition() from public, anon, authenticated, inventory_app;
revoke all on function public.reject_wholesale_order_item_update() from public, anon, authenticated, inventory_app;

comment on table public.orders is
  'Provider-neutral historical Commerce Orders; Wholesale is created RESERVED and may only transition to FULFILLED or CANCELLED.';
