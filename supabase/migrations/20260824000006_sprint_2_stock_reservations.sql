alter type public.stock_movement_type add value 'STOCK_CONSUMED';

create type public.stock_reservation_status as enum ('ACTIVE', 'RELEASED', 'CONSUMED');

create table public.stock_reservations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete restrict,
  inventory_position_id uuid not null,
  product_id uuid not null,
  location_id uuid not null,
  quantity bigint not null,
  source_namespace text not null,
  source_reference text not null,
  source_line_reference text,
  status public.stock_reservation_status not null default 'ACTIVE',
  consumed_stock_movement_id uuid references public.stock_movements(id) on delete restrict,
  actor_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint stock_reservations_position_business_fk
    foreign key (inventory_position_id, business_id)
    references public.inventory_positions(id, business_id) on delete restrict,
  constraint stock_reservations_product_business_fk
    foreign key (product_id, business_id)
    references public.products(id, business_id) on delete restrict,
  constraint stock_reservations_location_business_fk
    foreign key (location_id, business_id)
    references public.locations(id, business_id) on delete restrict,
  constraint stock_reservations_quantity_positive check (quantity > 0),
  constraint stock_reservations_namespace_nonblank check (length(btrim(source_namespace)) > 0),
  constraint stock_reservations_reference_nonblank check (length(btrim(source_reference)) > 0),
  constraint stock_reservations_line_reference_nonblank check (
    source_line_reference is null or length(btrim(source_line_reference)) > 0
  ),
  constraint stock_reservations_consumed_movement_pair check (
    (status = 'CONSUMED') = (consumed_stock_movement_id is not null)
  )
);

create unique index stock_reservations_source_identity_key
  on public.stock_reservations (
    business_id,
    source_namespace,
    source_reference,
    coalesce(source_line_reference, '')
  );
create index stock_reservations_position_status_idx
  on public.stock_reservations (inventory_position_id, status);
create index stock_reservations_business_created_idx
  on public.stock_reservations (business_id, created_at desc, id desc);

revoke all on public.stock_reservations from anon, authenticated, inventory_app;
grant select, insert, update on public.stock_reservations to inventory_app;
grant select on public.stock_reservations to authenticated;
grant usage on type public.stock_reservation_status to inventory_app;

alter table public.stock_reservations enable row level security;

create policy stock_reservations_select_active_member
  on public.stock_reservations for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy stock_reservations_insert_manager_or_owner
  on public.stock_reservations for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy stock_reservations_update_manager_or_owner
  on public.stock_reservations for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

comment on table public.stock_reservations is 'Inventory-owned provider-neutral reservations whose source identity is namespace, reference, and optional line reference.';
