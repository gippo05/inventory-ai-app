-- Sprint 4G reopened correction: pair physical movements with a real
-- same-transaction OnHand transition without relying on heap xmin values.
-- The evidence is private database state. It is created and consumed inside
-- the caller-owned transaction, so failed transactions roll it back.

create table public.inventory_position_transition_evidence_4g (
  id bigint generated always as identity primary key,
  transaction_id text not null,
  business_id uuid not null,
  inventory_position_id uuid not null,
  product_id uuid not null,
  location_id uuid not null,
  on_hand_before bigint not null,
  on_hand_after bigint not null,
  reserved_after bigint not null,
  available_after bigint not null,
  current_on_hand bigint not null,
  current_reserved bigint not null,
  current_available bigint not null,
  movement_count integer not null default 0,
  constraint inventory_position_transition_evidence_4g_transition_check
    check (on_hand_after <> on_hand_before),
  constraint inventory_position_transition_evidence_4g_final_state_check
    check (on_hand_after >= 0 and reserved_after >= 0
      and reserved_after <= on_hand_after
      and available_after = on_hand_after - reserved_after),
  constraint inventory_position_transition_evidence_4g_current_state_check
    check (current_on_hand >= 0 and current_reserved >= 0
      and current_reserved <= current_on_hand
      and current_available = current_on_hand - current_reserved),
  constraint inventory_position_transition_evidence_4g_count_check
    check (movement_count >= 0)
);

create index inventory_position_transition_evidence_4g_lookup_idx
  on public.inventory_position_transition_evidence_4g (
    transaction_id, business_id, inventory_position_id, product_id,
    location_id, current_on_hand
  );

-- No application role may inspect or mutate this transient pairing state.
revoke all on table public.inventory_position_transition_evidence_4g
  from public, anon, authenticated, inventory_app;
revoke all on sequence public.inventory_position_transition_evidence_4g_id_seq
  from public, anon, authenticated, inventory_app;

create or replace function public.capture_inventory_position_transition_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if current_setting('role', true) <> 'inventory_app'
     or new.on_hand_quantity is not distinct from old.on_hand_quantity then
    return new;
  end if;

  insert into public.inventory_position_transition_evidence_4g (
    transaction_id, business_id, inventory_position_id, product_id,
    location_id, on_hand_before, on_hand_after, reserved_after,
    available_after, current_on_hand, current_reserved, current_available
  ) values (
    pg_current_xact_id()::text, new.business_id, new.id, new.product_id,
    new.location_id, old.on_hand_quantity, new.on_hand_quantity,
    new.reserved_quantity, new.on_hand_quantity - new.reserved_quantity,
    old.on_hand_quantity, old.reserved_quantity,
    old.on_hand_quantity - old.reserved_quantity
  );
  return new;
end;
$$;

create trigger inventory_positions_transition_capture_4g
  after update of on_hand_quantity on public.inventory_positions
  for each row execute function public.capture_inventory_position_transition_4g();

create or replace function public.check_inventory_position_movement_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  transition public.inventory_position_transition_evidence_4g%rowtype;
begin
  if new.on_hand_quantity is not distinct from old.on_hand_quantity then
    return null;
  end if;

  select evidence.* into transition
    from public.inventory_position_transition_evidence_4g evidence
   where evidence.transaction_id = pg_current_xact_id()::text
     and evidence.business_id = new.business_id
     and evidence.inventory_position_id = new.id
     and evidence.product_id = new.product_id
     and evidence.location_id = new.location_id
     and evidence.on_hand_before = old.on_hand_quantity
     and evidence.on_hand_after = new.on_hand_quantity
   order by evidence.id
   limit 1
   for update;

  if not found then
    if current_setting('role', true) <> 'inventory_app' then
      return null;
    end if;
    raise exception using errcode = '23514',
      message = 'Inventory OnHand change lacks an exact current StockMovement';
  end if;

  if transition.current_on_hand <> new.on_hand_quantity then
    raise exception using errcode = '23514',
      message = 'Inventory position OnHand mismatch';
  end if;

  if transition.current_reserved <> new.reserved_quantity then
    raise exception using errcode = '23514',
      message = 'Inventory position reserved quantity mismatch';
  end if;

  if transition.current_available <> new.on_hand_quantity - new.reserved_quantity then
    raise exception using errcode = '23514',
      message = 'Inventory position available quantity mismatch';
  end if;

  if transition.movement_count <= 0 then
    raise exception using errcode = '23514',
      message = 'StockMovement count missing for completed transition';
  end if;

  delete from public.inventory_position_transition_evidence_4g
   where id = transition.id;
  return null;
end;
$$;

create or replace function public.check_stock_movement_position_4g()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  transition public.inventory_position_transition_evidence_4g%rowtype;
begin
  if current_setting('role', true) <> 'inventory_app' then return new; end if;

  select evidence.* into transition
    from public.inventory_position_transition_evidence_4g evidence
   where evidence.transaction_id = pg_current_xact_id()::text
     and evidence.business_id = new.business_id
     and evidence.inventory_position_id = new.inventory_position_id
     and evidence.product_id = new.product_id
     and evidence.location_id = new.location_id
     and evidence.on_hand_before = new.on_hand_before
     and evidence.on_hand_after = new.on_hand_after
     and evidence.reserved_after = new.reserved_after
     and evidence.available_after = new.available_after
     and evidence.current_on_hand = new.on_hand_before
   order by evidence.id
   limit 1
   for update;

  if not found then
    raise exception using errcode = '23514',
      message = 'StockMovement requires a same-transaction Inventory position transition';
  end if;

  if transition.on_hand_after > transition.on_hand_before then
    if new.quantity_delta <= 0
       or new.on_hand_after <= new.on_hand_before
       or new.on_hand_after > transition.on_hand_after then
      raise exception using errcode = '23514',
        message = 'StockMovement does not remain within the Inventory position transition';
    end if;
  elsif transition.on_hand_after < transition.on_hand_before then
    if new.quantity_delta >= 0
       or new.on_hand_after >= new.on_hand_before
       or new.on_hand_after < transition.on_hand_after then
      raise exception using errcode = '23514',
        message = 'StockMovement does not remain within the Inventory position transition';
    end if;
  else
    raise exception using errcode = '23514',
      message = 'StockMovement requires a non-empty Inventory position transition';
  end if;

  update public.inventory_position_transition_evidence_4g
     set current_on_hand = new.on_hand_after,
         current_reserved = new.reserved_after,
         current_available = new.available_after,
         movement_count = movement_count + 1
   where id = transition.id;
  return new;
end;
$$;

-- Existing unique indexes and Return source guards must retain their original
-- duplicate/error ordering. A regular AFTER trigger lets those checks report
-- first, while still rejecting an unmatched movement in the same statement.
drop trigger if exists stock_movements_position_complete_4g on public.stock_movements;
create trigger stock_movements_zz_pairing_complete_4g
  after insert on public.stock_movements
  for each row execute function public.check_stock_movement_position_4g();

revoke all on function public.capture_inventory_position_transition_4g()
  from public, anon, authenticated, inventory_app;
revoke all on function public.check_inventory_position_movement_4g()
  from public, anon, authenticated, inventory_app;
revoke all on function public.check_stock_movement_position_4g()
  from public, anon, authenticated, inventory_app;

comment on table public.inventory_position_transition_evidence_4g is
  'Private same-transaction evidence for pairing physical StockMovements with real Inventory OnHand transitions.';
comment on function public.check_inventory_position_movement_4g() is
  'Sprint 4G: every application OnHand transition requires private same-transaction StockMovement evidence.';
comment on function public.check_stock_movement_position_4g() is
  'Sprint 4G: every application physical StockMovement advances private same-transaction Inventory transition evidence.';
