-- Sprint 3C/3D Sales persistence and the trusted server boundary for
-- CompletePhysicalSale. Physical Store is the only production workflow in
-- this migration; the vocabulary keeps the frozen future channel terms
-- representable without adding Wholesale commands.

create type public.sales_channel as enum (
  'PHYSICAL_STORE', 'WHOLESALE', 'SHOPEE', 'LAZADA', 'TIKTOK_SHOP'
);
create type public.payment_terms as enum ('PAY_NOW', 'COD', 'CREDIT_AR');
create type public.payment_method as enum ('CASH', 'GCASH', 'MAYA', 'BANK_TRANSFER', 'CARD');
create type public.order_fulfillment_status as enum ('RESERVED', 'FULFILLED', 'CANCELLED');
create type public.order_item_target_type as enum ('PRODUCT', 'BUNDLE');
create type public.price_tier as enum ('RETAIL', 'TECHNICIAN');

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  location_id uuid not null,
  channel public.sales_channel not null,
  payment_terms public.payment_terms not null,
  fulfillment_status public.order_fulfillment_status not null,
  total_amount_minor bigint not null,
  total_amount_currency varchar(3) not null,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  fulfilled_at timestamptz,
  constraint orders_id_business_key unique (id, business_id),
  constraint orders_location_business_fk foreign key (location_id, business_id)
    references public.locations(id, business_id) on delete restrict,
  constraint orders_total_nonnegative check (total_amount_minor >= 0),
  constraint orders_total_currency_php check (total_amount_currency = 'PHP'),
  constraint orders_total_currency_format check (total_amount_currency ~ '^[A-Z]{3}$'),
  constraint orders_fulfillment_timestamp_pair check (
    (fulfillment_status = 'FULFILLED') = (fulfilled_at is not null)
  ),
  constraint orders_physical_store_pay_now check (
    channel <> 'PHYSICAL_STORE' or payment_terms = 'PAY_NOW'
  )
);

create index orders_business_created_idx on public.orders (business_id, created_at desc, id desc);
create index orders_business_location_idx on public.orders (business_id, location_id, created_at desc);

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  order_id uuid not null,
  target_type public.order_item_target_type not null,
  target_id uuid not null,
  name_snapshot text not null check (length(btrim(name_snapshot)) > 0),
  sku_snapshot text not null check (length(btrim(sku_snapshot)) > 0),
  quantity bigint not null check (quantity > 0),
  selected_price_tier public.price_tier,
  base_unit_price_minor bigint not null,
  base_unit_price_currency varchar(3) not null,
  manual_discount_per_unit_minor bigint not null default 0,
  manual_discount_per_unit_currency varchar(3) not null default 'PHP',
  final_unit_price_minor bigint not null,
  final_unit_price_currency varchar(3) not null,
  line_total_minor bigint not null,
  line_total_currency varchar(3) not null,
  unit_cost_snapshot_minor bigint,
  unit_cost_snapshot_currency varchar(3),
  created_at timestamptz not null default now(),
  constraint order_items_id_business_key unique (id, business_id),
  constraint order_items_order_business_fk foreign key (order_id, business_id)
    references public.orders(id, business_id) on delete cascade,
  constraint order_items_base_nonnegative check (base_unit_price_minor >= 0),
  constraint order_items_discount_nonnegative check (manual_discount_per_unit_minor >= 0),
  constraint order_items_discount_within_base check (manual_discount_per_unit_minor <= base_unit_price_minor),
  constraint order_items_final_nonnegative check (final_unit_price_minor >= 0),
  constraint order_items_line_nonnegative check (line_total_minor >= 0),
  constraint order_items_cost_nonnegative check (unit_cost_snapshot_minor is null or unit_cost_snapshot_minor >= 0),
  constraint order_items_base_currency_php check (base_unit_price_currency = 'PHP'),
  constraint order_items_discount_currency_php check (manual_discount_per_unit_currency = 'PHP'),
  constraint order_items_final_currency_php check (final_unit_price_currency = 'PHP'),
  constraint order_items_line_currency_php check (line_total_currency = 'PHP'),
  constraint order_items_cost_pair check ((unit_cost_snapshot_minor is null) = (unit_cost_snapshot_currency is null)),
  constraint order_items_cost_currency_php check (unit_cost_snapshot_currency is null or unit_cost_snapshot_currency = 'PHP'),
  constraint order_items_currency_formats check (
    base_unit_price_currency ~ '^[A-Z]{3}$'
    and manual_discount_per_unit_currency ~ '^[A-Z]{3}$'
    and final_unit_price_currency ~ '^[A-Z]{3}$'
    and line_total_currency ~ '^[A-Z]{3}$'
    and (unit_cost_snapshot_currency is null or unit_cost_snapshot_currency ~ '^[A-Z]{3}$')
  )
);

create index order_items_business_order_idx on public.order_items (business_id, order_id, created_at, id);
create index order_items_business_target_idx on public.order_items (business_id, target_type, target_id);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  order_id uuid not null,
  method public.payment_method not null,
  amount_minor bigint not null,
  amount_currency varchar(3) not null,
  external_reference text,
  recorded_by uuid not null references auth.users(id) on delete restrict,
  recorded_at timestamptz not null default now(),
  constraint payments_id_business_key unique (id, business_id),
  constraint payments_order_business_fk foreign key (order_id, business_id)
    references public.orders(id, business_id) on delete cascade,
  constraint payments_amount_positive check (amount_minor > 0),
  constraint payments_amount_currency_php check (amount_currency = 'PHP'),
  constraint payments_amount_currency_format check (amount_currency ~ '^[A-Z]{3}$'),
  constraint payments_external_reference_nonblank check (
    external_reference is null or length(btrim(external_reference)) > 0
  )
);

create index payments_business_order_idx on public.payments (business_id, order_id, recorded_at, id);

create or replace function public.reject_completed_physical_order_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (select 1 from public.businesses where id = old.business_id)
     and old.channel = 'PHYSICAL_STORE' and old.fulfillment_status = 'FULFILLED' then
    raise exception using errcode = '23514', message = 'Completed Physical Store orders are immutable';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create or replace function public.reject_physical_order_item_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (
    select 1 from public.orders
     where id = old.order_id
       and business_id = old.business_id
       and channel = 'PHYSICAL_STORE'
       and fulfillment_status = 'FULFILLED'
  ) then
    raise exception using errcode = '23514', message = 'Completed Physical Store order items are immutable';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create or replace function public.reject_physical_payment_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (
    select 1 from public.orders
     where id = old.order_id
       and business_id = old.business_id
       and channel = 'PHYSICAL_STORE'
       and fulfillment_status = 'FULFILLED'
  ) then
    raise exception using errcode = '23514', message = 'Completed Physical Store payments are immutable';
  end if;
  return old;
end;
$$;

revoke all on function public.reject_completed_physical_order_mutation() from public, anon, authenticated, inventory_app;
revoke all on function public.reject_physical_order_item_mutation() from public, anon, authenticated, inventory_app;
revoke all on function public.reject_physical_payment_mutation() from public, anon, authenticated, inventory_app;

create trigger orders_reject_completed_physical_mutation
  before update on public.orders
  for each row execute function public.reject_completed_physical_order_mutation();
create trigger order_items_reject_physical_mutation
  before update on public.order_items
  for each row execute function public.reject_physical_order_item_mutation();
create trigger payments_reject_physical_mutation
  before update on public.payments
  for each row execute function public.reject_physical_payment_mutation();

revoke all on public.orders, public.order_items, public.payments from anon, authenticated, inventory_app;
grant select, insert on public.orders, public.order_items, public.payments to inventory_app;
grant usage on type public.sales_channel, public.payment_terms, public.payment_method,
  public.order_fulfillment_status, public.order_item_target_type, public.price_tier to inventory_app;

alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.payments enable row level security;

create policy orders_select_active_member
  on public.orders for select to inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy orders_insert_sales_operation
  on public.orders for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
  );

create policy order_items_select_active_member
  on public.order_items for select to inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy order_items_insert_sales_operation
  on public.order_items for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
  );

create policy payments_select_active_member
  on public.payments for select to inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy payments_insert_sales_operation
  on public.payments for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
  );

-- The generic Sprint 2 idempotency/outbox records remain shared persistence,
-- but Sales needs the same narrow server marker as the new Sales tables so a
-- Cashier can perform one authorized operation without direct table access.
alter policy idempotency_records_insert_manager_or_owner
  on public.idempotency_records
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
    or (
      current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );
alter policy idempotency_records_update_manager_or_owner
  on public.idempotency_records
  using (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
    or (
      current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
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
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
    or (
      current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );
alter policy outbox_events_insert_manager_or_owner
  on public.outbox_events
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve', 'inventory.reserve-bundle', 'inventory.release', 'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
    or (
      current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

comment on table public.orders is 'Provider-neutral historical Commerce Orders; payment balance fields are derived, not stored.';
comment on table public.order_items is 'Immutable historical OrderItem snapshots, including internal cost basis protected by the server boundary.';
comment on table public.payments is 'Immutable actual money applied to an Order; tendered cash and change are not persisted.';
