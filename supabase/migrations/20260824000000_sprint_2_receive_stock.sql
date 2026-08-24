-- Sprint 2 first authoritative transaction foundation.
-- This migration intentionally implements ReceiveStock dependencies only.

alter table public.locations
  add constraint locations_id_business_key unique (id, business_id);

create type public.stock_movement_type as enum ('STOCK_RECEIVED');

create table public.inventory_positions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete restrict,
  product_id uuid not null,
  location_id uuid not null,
  on_hand_quantity bigint not null default 0,
  reserved_quantity bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint inventory_positions_id_business_key unique (id, business_id),
  constraint inventory_positions_business_product_location_key unique (business_id, product_id, location_id),
  constraint inventory_positions_product_business_fk
    foreign key (product_id, business_id)
    references public.products(id, business_id) on delete restrict,
  constraint inventory_positions_location_business_fk
    foreign key (location_id, business_id)
    references public.locations(id, business_id) on delete restrict,
  constraint inventory_positions_on_hand_nonnegative check (on_hand_quantity >= 0),
  constraint inventory_positions_reserved_nonnegative check (reserved_quantity >= 0),
  constraint inventory_positions_reserved_within_on_hand check (reserved_quantity <= on_hand_quantity)
);

create index inventory_positions_business_id_idx
  on public.inventory_positions (business_id);
create index inventory_positions_product_location_idx
  on public.inventory_positions (product_id, location_id);

create table public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete restrict,
  inventory_position_id uuid not null,
  product_id uuid not null,
  location_id uuid not null,
  movement_type public.stock_movement_type not null,
  quantity_delta bigint not null,
  on_hand_before bigint not null,
  on_hand_after bigint not null,
  reserved_after bigint not null,
  available_after bigint not null,
  actor_id uuid not null references auth.users(id) on delete restrict,
  operation_namespace text not null,
  idempotency_key text not null,
  occurred_at timestamptz not null default now(),
  constraint stock_movements_position_business_fk
    foreign key (inventory_position_id, business_id)
    references public.inventory_positions(id, business_id) on delete restrict,
  constraint stock_movements_product_business_fk
    foreign key (product_id, business_id)
    references public.products(id, business_id) on delete restrict,
  constraint stock_movements_location_business_fk
    foreign key (location_id, business_id)
    references public.locations(id, business_id) on delete restrict,
  constraint stock_movements_operation_key unique (business_id, operation_namespace, idempotency_key),
  constraint stock_movements_nonzero_delta check (quantity_delta <> 0),
  constraint stock_movements_on_hand_before_nonnegative check (on_hand_before >= 0),
  constraint stock_movements_on_hand_after_nonnegative check (on_hand_after >= 0),
  constraint stock_movements_reserved_after_nonnegative check (reserved_after >= 0),
  constraint stock_movements_reserved_after_within_on_hand check (reserved_after <= on_hand_after),
  constraint stock_movements_available_after_nonnegative check (available_after >= 0),
  constraint stock_movements_namespace_nonblank check (length(btrim(operation_namespace)) > 0),
  constraint stock_movements_key_nonblank check (length(btrim(idempotency_key)) > 0)
);

create index stock_movements_business_time_idx
  on public.stock_movements (business_id, occurred_at desc, id desc);
create index stock_movements_position_time_idx
  on public.stock_movements (inventory_position_id, occurred_at desc, id desc);

create table public.idempotency_records (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete restrict,
  operation_namespace text not null,
  idempotency_key text not null,
  request_fingerprint text not null,
  outcome jsonb,
  actor_id uuid not null references auth.users(id) on delete restrict,
  committed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint idempotency_records_business_operation_key
    unique (business_id, operation_namespace, idempotency_key),
  constraint idempotency_records_namespace_nonblank check (length(btrim(operation_namespace)) > 0),
  constraint idempotency_records_key_nonblank check (length(btrim(idempotency_key)) > 0),
  constraint idempotency_records_outcome_pair check ((outcome is null) = (committed_at is null))
);

create index idempotency_records_business_id_idx
  on public.idempotency_records (business_id);

create table public.outbox_events (
  id uuid primary key,
  business_id uuid not null references public.businesses(id) on delete restrict,
  aggregate_type text not null,
  aggregate_id uuid not null,
  event_type text not null,
  payload jsonb not null,
  actor_id uuid not null references auth.users(id) on delete restrict,
  operation_namespace text not null,
  idempotency_key text not null,
  occurred_at timestamptz not null default now(),
  constraint outbox_events_operation_event_key
    unique (business_id, operation_namespace, idempotency_key, event_type),
  constraint outbox_events_namespace_nonblank check (length(btrim(operation_namespace)) > 0),
  constraint outbox_events_key_nonblank check (length(btrim(idempotency_key)) > 0)
);

create index outbox_events_business_time_idx
  on public.outbox_events (business_id, occurred_at desc, id desc);

create or replace function public.reject_inventory_immutable_record_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  raise exception using errcode = '23514', message = 'Inventory audit records are immutable';
end;
$$;

revoke all on function public.reject_inventory_immutable_record_mutation() from public, anon, authenticated, inventory_app;

create trigger stock_movements_reject_mutation
  before update or delete on public.stock_movements
  for each row execute function public.reject_inventory_immutable_record_mutation();

create trigger outbox_events_reject_mutation
  before update or delete on public.outbox_events
  for each row execute function public.reject_inventory_immutable_record_mutation();

revoke all on public.inventory_positions, public.stock_movements,
  public.idempotency_records, public.outbox_events
from anon, authenticated, inventory_app;

grant select, insert, update on public.inventory_positions to inventory_app;
grant select on public.inventory_positions to authenticated;
grant select, insert on public.stock_movements to inventory_app;
grant select on public.stock_movements to authenticated;
grant select, insert, update on public.idempotency_records to inventory_app;
grant insert on public.outbox_events to inventory_app;
grant usage on type public.stock_movement_type to inventory_app;

alter table public.inventory_positions enable row level security;
alter table public.stock_movements enable row level security;
alter table public.idempotency_records enable row level security;
alter table public.outbox_events enable row level security;

create policy inventory_positions_select_active_member
  on public.inventory_positions for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy inventory_positions_insert_manager_or_owner
  on public.inventory_positions for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy inventory_positions_update_manager_or_owner
  on public.inventory_positions for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy stock_movements_select_active_member
  on public.stock_movements for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy stock_movements_insert_manager_or_owner
  on public.stock_movements for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy idempotency_records_select_active_member
  on public.idempotency_records for select to inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy idempotency_records_insert_manager_or_owner
  on public.idempotency_records for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy idempotency_records_update_manager_or_owner
  on public.idempotency_records for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy outbox_events_insert_manager_or_owner
  on public.outbox_events for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

comment on table public.inventory_positions is 'Inventory-owned Product x Location physical quantities; Available is derived as On Hand minus Reserved.';
comment on table public.stock_movements is 'Append-only physical inventory history.';
comment on table public.idempotency_records is 'Generic tenant-scoped committed operation identities and canonical command fingerprints.';
comment on table public.outbox_events is 'Append-only transactional outbox events committed with authoritative business state.';
