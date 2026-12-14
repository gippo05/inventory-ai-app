-- Sprint 4 owner decisions, 2026-09-06. Financial refunds, physical Returns and
-- Inventory restock are separate facts. This forward migration preserves Payments.
create table public.returns (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  location_id uuid not null,
  order_id uuid not null,
  reason text not null check(length(btrim(reason)) between 1 and 2000),
  requested_by uuid not null references auth.users(id) on delete restrict,
  recorded_at timestamptz not null default now(),
  unique(id,business_id),
  foreign key(location_id,business_id) references public.locations(id,business_id) on delete restrict,
  foreign key(order_id,business_id) references public.orders(id,business_id) on delete cascade
);
create table public.return_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  location_id uuid not null,
  return_id uuid not null,
  order_id uuid not null,
  order_item_id uuid not null,
  target_type public.order_item_target_type not null,
  target_id uuid not null,
  quantity bigint not null check(quantity>0),
  state text not null default 'RECORDED' check(state in ('RECORDED','RECEIVED','INSPECTED')),
  historical_components_snapshot jsonb,
  historical_bundle_source text check(historical_bundle_source in ('ORDER_ITEM_SNAPSHOT','LEGACY_SALE_MOVEMENTS')),
  received_by uuid references auth.users(id) on delete restrict,
  received_at timestamptz,
  sellable_quantity bigint,
  unsellable_quantity bigint,
  inspected_by uuid references auth.users(id) on delete restrict,
  inspected_at timestamptz,
  inspection_note text check(inspection_note is null or length(inspection_note)<=2000),
  created_at timestamptz not null default now(),
  unique(id,business_id),
  foreign key(return_id,business_id) references public.returns(id,business_id) on delete cascade,
  foreign key(order_id,business_id) references public.orders(id,business_id) on delete cascade,
  foreign key(order_item_id,business_id) references public.order_items(id,business_id) on delete cascade,
  foreign key(location_id,business_id) references public.locations(id,business_id) on delete restrict,
  constraint return_items_receipt_shape check (
    (state='RECORDED' and received_by is null and received_at is null)
    or (state in ('RECEIVED','INSPECTED') and received_by is not null and received_at is not null)
  ),
  constraint return_items_inspection_shape check (
    (state<>'INSPECTED' and sellable_quantity is null and unsellable_quantity is null
      and inspected_by is null and inspected_at is null and inspection_note is null)
    or (state='INSPECTED' and sellable_quantity is not null and unsellable_quantity is not null
      and sellable_quantity>=0 and unsellable_quantity>=0
      and sellable_quantity::numeric+unsellable_quantity::numeric=quantity::numeric
      and inspected_by is not null and inspected_at is not null)
  ),
  constraint return_items_historical_pair check ((historical_components_snapshot is null)=(historical_bundle_source is null))
);
create table public.refund_requests (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  location_id uuid not null,
  order_id uuid not null,
  return_id uuid,
  return_item_id uuid,
  amount_minor bigint not null check(amount_minor>0),
  amount_currency varchar(3) not null check(amount_currency='PHP'),
  reason text not null check(length(btrim(reason)) between 1 and 2000),
  status text not null default 'PENDING' check(status in ('PENDING','APPROVED','REJECTED')),
  requested_by uuid not null references auth.users(id) on delete restrict,
  requested_at timestamptz not null default now(),
  decided_by uuid references auth.users(id) on delete restrict,
  decided_at timestamptz,
  unique(id,business_id),
  foreign key(order_id,business_id) references public.orders(id,business_id) on delete cascade,
  foreign key(location_id,business_id) references public.locations(id,business_id) on delete restrict,
  foreign key(return_id,business_id) references public.returns(id,business_id) on delete restrict,
  foreign key(return_item_id,business_id) references public.return_items(id,business_id) on delete restrict,
  check(return_item_id is null or return_id is not null),
  check((status='PENDING' and decided_by is null and decided_at is null)
    or (status in ('APPROVED','REJECTED') and decided_by is not null and decided_at is not null))
);
create table public.refunds (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  location_id uuid not null,
  order_id uuid not null,
  refund_request_id uuid not null unique,
  return_id uuid,
  return_item_id uuid,
  amount_minor bigint not null check(amount_minor>0),
  amount_currency varchar(3) not null check(amount_currency='PHP'),
  approved_by uuid not null references auth.users(id) on delete restrict,
  refunded_at timestamptz not null default now(),
  unique(id,business_id),
  foreign key(order_id,business_id) references public.orders(id,business_id) on delete cascade,
  foreign key(location_id,business_id) references public.locations(id,business_id) on delete restrict,
  foreign key(refund_request_id,business_id) references public.refund_requests(id,business_id) on delete cascade,
  foreign key(return_id,business_id) references public.returns(id,business_id) on delete restrict,
  foreign key(return_item_id,business_id) references public.return_items(id,business_id) on delete restrict
);
create index returns_scope_created_idx on public.returns(business_id,location_id,recorded_at desc,id);
create index returns_order_idx on public.returns(business_id,order_id);
create index return_items_order_item_idx on public.return_items(business_id,order_item_id);
create index return_items_return_idx on public.return_items(business_id,return_id);
create index refund_requests_order_idx on public.refund_requests(business_id,order_id,requested_at,id);
create index refunds_order_idx on public.refunds(business_id,order_id,refunded_at,id);

-- Exact historical source only. Old POS movements were aggregated per Product,
-- so reconstruction is unambiguous only for a sale containing one Bundle line.
-- Mixed lines cannot attribute shared Products to an individual Bundle.
create function public.return_historical_components(target_business uuid,target_item uuid)
returns jsonb language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare
  item public.order_items%rowtype;
  original_key text;
  result jsonb;
begin
  if not public.current_user_has_active_membership(target_business) then return null; end if;
  select * into item from public.order_items where id=target_item and business_id=target_business;
  if not found or item.target_type<>'BUNDLE' then return null; end if;
  if item.bundle_components_snapshot is not null then
    if jsonb_typeof(item.bundle_components_snapshot)<>'array' or jsonb_array_length(item.bundle_components_snapshot)=0 then return null; end if;
    return item.bundle_components_snapshot;
  end if;
  if not exists(select 1 from public.orders o where o.id=item.order_id and o.business_id=target_business
    and o.channel='PHYSICAL_STORE' and o.fulfillment_status='FULFILLED' and o.fulfilled_at is not null) then return null; end if;
  if (select count(*) from public.order_items where business_id=target_business and order_id=item.order_id)<>1 then return null; end if;
  if (select count(*) from public.idempotency_records where business_id=target_business
    and operation_namespace='sales.complete-physical-sale' and committed_at is not null
    and outcome->>'kind'='COMPLETE_PHYSICAL_SALE' and outcome->>'orderId'=item.order_id::text)<>1 then return null; end if;
  select idempotency_key into original_key from public.idempotency_records where business_id=target_business
    and operation_namespace='sales.complete-physical-sale' and committed_at is not null
    and outcome->>'kind'='COMPLETE_PHYSICAL_SALE' and outcome->>'orderId'=item.order_id::text;
  if exists(select 1 from public.stock_movements m join public.orders o on o.id=item.order_id and o.business_id=m.business_id
    where m.business_id=target_business and m.operation_namespace='sales.complete-physical-sale'
      and m.idempotency_key=original_key||':product:'||m.product_id::text
      and (m.movement_type::text<>'SALE_FULFILLMENT' or m.quantity_delta>=0 or (-m.quantity_delta::numeric)%item.quantity<>0 or m.location_id<>o.location_id)) then return null; end if;
  select jsonb_agg(jsonb_build_object('productId',m.product_id::text,'requiredQuantity',((-m.quantity_delta::numeric)/item.quantity)::bigint::text) order by m.product_id)
    into result from public.stock_movements m join public.orders o on o.id=item.order_id and o.business_id=m.business_id
    where m.business_id=target_business and m.location_id=o.location_id
      and m.operation_namespace='sales.complete-physical-sale' and m.movement_type::text='SALE_FULFILLMENT'
      and m.idempotency_key=original_key||':product:'||m.product_id::text;
  return result;
end;
$$;
revoke all on function public.return_historical_components(uuid,uuid) from public,anon,authenticated;
grant execute on function public.return_historical_components(uuid,uuid) to inventory_app;

create function public.guard_return_record()
returns trigger language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare parent public.orders%rowtype;
begin
  if tg_op<>'INSERT' then
    if tg_op='DELETE' and not exists(select 1 from public.businesses where id=old.business_id) then return old; end if;
    raise exception using errcode='23514',message='Return records are immutable';
  end if;
  if current_setting('role',true)<>'inventory_app'
    or current_setting('request.sales_internal_operation',true) is distinct from 'sales.create-return'
    or new.requested_by<>auth.uid()
    or not public.current_user_has_any_business_role(new.business_id,array['OWNER','MANAGER','CASHIER']::public.business_membership_role[]) then
    raise exception using errcode='42501',message='Return recording is not authorized';
  end if;
  select * into parent from public.orders where id=new.order_id and business_id=new.business_id for update;
  if not found or parent.location_id<>new.location_id or parent.fulfillment_status<>'FULFILLED' then
    raise exception using errcode='23514',message='Return requires a fulfilled original order in the same location';
  end if;
  return new;
end;
$$;
create trigger returns_guard before insert or update or delete on public.returns for each row execute function public.guard_return_record();

create function public.guard_return_item()
returns trigger language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare
  parent public.returns%rowtype;
  item public.order_items%rowtype;
  prior_quantity numeric;
  components jsonb;
  expected_source text;
  operation text:=current_setting('request.sales_internal_operation',true);
begin
  if tg_op='DELETE' then
    if not exists(select 1 from public.businesses where id=old.business_id) then return old; end if;
    raise exception using errcode='23514',message='Return items are immutable except receipt and inspection';
  end if;
  if current_setting('role',true)<>'inventory_app' or not public.current_user_has_active_membership(new.business_id) then
    raise exception using errcode='42501',message='Return item operation is not authorized';
  end if;
  if tg_op='INSERT' then
    if operation is distinct from 'sales.create-return' or new.state<>'RECORDED' then
      raise exception using errcode='42501',message='Return item creation requires the recording operation';
    end if;
    -- Same authoritative parent lock as application and financial collection.
    perform 1 from public.orders where id=new.order_id and business_id=new.business_id and location_id=new.location_id and fulfillment_status='FULFILLED' for update;
    if not found then raise exception using errcode='23514',message='Return original order is invalid'; end if;
    select * into parent from public.returns where id=new.return_id and business_id=new.business_id;
    if not found or parent.order_id<>new.order_id or parent.location_id<>new.location_id or parent.requested_by<>auth.uid() then
      raise exception using errcode='23514',message='Return item parent mismatch';
    end if;
    select * into item from public.order_items where id=new.order_item_id and business_id=new.business_id and order_id=new.order_id for update;
    if not found then raise exception using errcode='23514',message='Return original item mismatch'; end if;
    if new.target_type is distinct from item.target_type or new.target_id is distinct from item.target_id then
      raise exception using errcode='23514',message='Return target must match the immutable original OrderItem';
    end if;
    select coalesce(sum(quantity),0) into prior_quantity from public.return_items where business_id=new.business_id and order_item_id=new.order_item_id;
    if prior_quantity+new.quantity::numeric>item.quantity::numeric then raise exception using errcode='23514',message='Return exceeds sold quantity'; end if;
    components:=public.return_historical_components(new.business_id,new.order_item_id);
    expected_source:=case when components is null then null when item.bundle_components_snapshot is not null then 'ORDER_ITEM_SNAPSHOT' else 'LEGACY_SALE_MOVEMENTS' end;
    if new.historical_components_snapshot is distinct from components or new.historical_bundle_source is distinct from expected_source then
      raise exception using errcode='23514',message='Return historical components must match authoritative original sale';
    end if;
  else
    if (to_jsonb(new)-array['state','received_by','received_at','sellable_quantity','unsellable_quantity','inspected_by','inspected_at','inspection_note'])
      is distinct from (to_jsonb(old)-array['state','received_by','received_at','sellable_quantity','unsellable_quantity','inspected_by','inspected_at','inspection_note']) then
      raise exception using errcode='23514',message='Return identity and quantities are immutable';
    end if;
    if operation='sales.receive-return' and old.state='RECORDED' and new.state='RECEIVED'
      and new.received_by=auth.uid() and new.received_at is not null then
      return new;
    elsif operation='sales.inspect-return' and old.state='RECEIVED' and new.state='INSPECTED'
      and new.inspected_by=auth.uid() and new.inspected_at is not null
      and new.received_by is not distinct from old.received_by and new.received_at is not distinct from old.received_at
      and public.current_user_has_any_business_role(new.business_id,array['OWNER','MANAGER']::public.business_membership_role[]) then
      if new.sellable_quantity>0 and new.historical_components_snapshot is null
        and exists(select 1 from public.order_items where id=new.order_item_id and business_id=new.business_id and target_type='BUNDLE') then
        raise exception using errcode='23514',message='HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE';
      end if;
      return new;
    else
      raise exception using errcode='42501',message='Return lifecycle transition is not authorized';
    end if;
  end if;
  return new;
end;
$$;
create trigger return_items_guard before insert or update or delete on public.return_items for each row execute function public.guard_return_item();

create function public.guard_refund_request()
returns trigger language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare parent public.orders%rowtype;operation text:=current_setting('request.sales_internal_operation',true);
begin
  if tg_op='DELETE' then
    if not exists(select 1 from public.businesses where id=old.business_id) then return old; end if;
    raise exception using errcode='23514',message='Refund requests cannot be deleted';
  end if;
  if current_setting('role',true)<>'inventory_app' or not public.current_user_has_active_membership(new.business_id) then
    raise exception using errcode='42501',message='Refund request operation is not authorized';
  end if;
  if tg_op='INSERT' then
    if operation is distinct from 'sales.request-refund' or new.status<>'PENDING' or new.requested_by<>auth.uid() then
      raise exception using errcode='42501',message='Refund request creation is not authorized';
    end if;
    select * into parent from public.orders where id=new.order_id and business_id=new.business_id for update;
    if not found or parent.location_id<>new.location_id then raise exception using errcode='23514',message='Refund order scope mismatch'; end if;
    if new.return_id is not null and not exists(select 1 from public.returns r where r.id=new.return_id and r.business_id=new.business_id and r.location_id=new.location_id and r.order_id=new.order_id) then
      raise exception using errcode='23514',message='Refund Return scope mismatch';
    end if;
    if new.return_item_id is not null and not exists(select 1 from public.return_items ri where ri.id=new.return_item_id and ri.business_id=new.business_id and ri.return_id=new.return_id and ri.order_id=new.order_id and ri.location_id=new.location_id) then
      raise exception using errcode='23514',message='Refund ReturnItem scope mismatch';
    end if;
  else
    if (to_jsonb(new)-array['status','decided_by','decided_at']) is distinct from (to_jsonb(old)-array['status','decided_by','decided_at']) then
      raise exception using errcode='23514',message='Refund request facts are immutable';
    end if;
    if old.status<>'PENDING' or new.decided_by<>auth.uid() or new.decided_at is null
      or not public.current_user_has_any_business_role(new.business_id,array['OWNER','MANAGER']::public.business_membership_role[])
      or not ((operation='sales.approve-refund' and new.status='APPROVED') or (operation='sales.reject-refund' and new.status='REJECTED')) then
      raise exception using errcode='42501',message='Refund decision is not authorized';
    end if;
  end if;
  return new;
end;
$$;
create trigger refund_requests_guard before insert or update or delete on public.refund_requests for each row execute function public.guard_refund_request();

create function public.guard_refund_fact()
returns trigger language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare request public.refund_requests%rowtype;paid numeric;refunded numeric;
begin
  if tg_op<>'INSERT' then
    if tg_op='DELETE' and not exists(select 1 from public.businesses where id=old.business_id) then return old; end if;
    raise exception using errcode='23514',message='Refund financial facts are immutable';
  end if;
  if current_setting('role',true)<>'inventory_app'
    or current_setting('request.sales_internal_operation',true) is distinct from 'sales.approve-refund'
    or new.approved_by<>auth.uid()
    or not public.current_user_has_any_business_role(new.business_id,array['OWNER','MANAGER']::public.business_membership_role[]) then
    raise exception using errcode='42501',message='Financial refund approval is not authorized';
  end if;
  perform 1 from public.orders where id=new.order_id and business_id=new.business_id and location_id=new.location_id for update;
  if not found then raise exception using errcode='23514',message='Refund order scope mismatch'; end if;
  select * into request from public.refund_requests where id=new.refund_request_id and business_id=new.business_id for update;
  if not found or request.status<>'APPROVED' or request.order_id<>new.order_id or request.location_id<>new.location_id
    or request.return_id is distinct from new.return_id or request.return_item_id is distinct from new.return_item_id
    or request.amount_minor<>new.amount_minor or request.amount_currency<>new.amount_currency
    or request.decided_by<>new.approved_by or request.decided_at<>new.refunded_at then
    raise exception using errcode='23514',message='Financial refund must exactly match approved request';
  end if;
  select coalesce(sum(amount_minor),0) into paid from public.payments where business_id=new.business_id and order_id=new.order_id;
  select coalesce(sum(amount_minor),0) into refunded from public.refunds where business_id=new.business_id and order_id=new.order_id;
  if refunded+new.amount_minor::numeric>paid then raise exception using errcode='23514',message='Refund exceeds actual collected money'; end if;
  return new;
end;
$$;
create trigger refunds_guard before insert or update or delete on public.refunds for each row execute function public.guard_refund_fact();

-- Approval cannot commit without its one immutable financial effect.
create function public.check_refund_approval_effect()
returns trigger language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare request public.refund_requests%rowtype;effects bigint;
begin
  select * into request from public.refund_requests where id=new.id and business_id=new.business_id;
  if not found then return null; end if;
  select count(*) into effects from public.refunds where refund_request_id=request.id and business_id=request.business_id;
  if (request.status='APPROVED' and effects<>1) or (request.status<>'APPROVED' and effects<>0) then
    raise exception using errcode='23514',message='Refund approval and financial effect must commit atomically';
  end if;
  return null;
end;
$$;
create constraint trigger refund_requests_effect_complete after insert or update on public.refund_requests
  deferrable initially deferred for each row execute function public.check_refund_approval_effect();

revoke all on function public.guard_return_record(),public.guard_return_item(),public.guard_refund_request(),public.guard_refund_fact(),public.check_refund_approval_effect() from public,anon,authenticated,inventory_app;
revoke all on public.returns,public.return_items,public.refund_requests,public.refunds from public,anon,authenticated,inventory_app;
grant select,insert on public.returns,public.refunds to inventory_app;
grant select,insert,update on public.return_items,public.refund_requests to inventory_app;
alter table public.returns enable row level security;
alter table public.return_items enable row level security;
alter table public.refund_requests enable row level security;
alter table public.refunds enable row level security;
create policy returns_read on public.returns for select to inventory_app using(public.current_user_has_active_membership(business_id));
create policy return_items_read on public.return_items for select to inventory_app using(public.current_user_has_active_membership(business_id));
create policy refund_requests_read on public.refund_requests for select to inventory_app using(public.current_user_has_active_membership(business_id));
create policy refunds_read on public.refunds for select to inventory_app using(public.current_user_has_active_membership(business_id));
create policy returns_record on public.returns for insert to inventory_app with check(
  current_setting('request.sales_internal_operation',true)='sales.create-return' and requested_by=auth.uid()
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER','CASHIER']::public.business_membership_role[]));
create policy return_items_record on public.return_items for insert to inventory_app with check(
  current_setting('request.sales_internal_operation',true)='sales.create-return'
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER','CASHIER']::public.business_membership_role[]));
create policy return_items_progress on public.return_items for update to inventory_app using(
  (current_setting('request.sales_internal_operation',true)='sales.receive-return' and public.current_user_has_active_membership(business_id))
  or (current_setting('request.sales_internal_operation',true)='sales.inspect-return' and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[])))
  with check(
  (current_setting('request.sales_internal_operation',true)='sales.receive-return' and public.current_user_has_active_membership(business_id))
  or (current_setting('request.sales_internal_operation',true)='sales.inspect-return' and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[])));
create policy refund_requests_request on public.refund_requests for insert to inventory_app with check(
  current_setting('request.sales_internal_operation',true)='sales.request-refund' and requested_by=auth.uid() and public.current_user_has_active_membership(business_id));
create policy refund_requests_decide on public.refund_requests for update to inventory_app using(
  current_setting('request.sales_internal_operation',true) in ('sales.approve-refund','sales.reject-refund')
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]))
  with check(current_setting('request.sales_internal_operation',true) in ('sales.approve-refund','sales.reject-refund')
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]));
create policy refunds_approve on public.refunds for insert to inventory_app with check(
  current_setting('request.sales_internal_operation',true)='sales.approve-refund' and approved_by=auth.uid()
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]));

-- FOR UPDATE needs UPDATE visibility; no order mutation is authorized here.
create policy orders_lock_returns on public.orders for update to inventory_app using(
  current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.request-refund')
  and public.current_user_has_active_membership(business_id)
  or current_setting('request.sales_internal_operation',true) in ('sales.inspect-return','sales.approve-refund','sales.reject-refund')
  and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[])) with check(false);
create policy idempotency_insert_returns on public.idempotency_records for insert to inventory_app with check(
  current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.inspect-return','sales.request-refund','sales.approve-refund','sales.reject-refund')
  and operation_namespace=current_setting('request.sales_internal_operation',true) and actor_id=auth.uid()
  and ((current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.request-refund')
        and public.current_user_has_active_membership(business_id))
    or (current_setting('request.sales_internal_operation',true) in ('sales.inspect-return','sales.approve-refund','sales.reject-refund')
        and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]))));
create policy idempotency_update_returns on public.idempotency_records for update to inventory_app using(
  current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.inspect-return','sales.request-refund','sales.approve-refund','sales.reject-refund')
  and operation_namespace=current_setting('request.sales_internal_operation',true) and public.current_user_has_active_membership(business_id))
  with check(current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.inspect-return','sales.request-refund','sales.approve-refund','sales.reject-refund')
  and operation_namespace=current_setting('request.sales_internal_operation',true)
  and ((current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.request-refund')
        and public.current_user_has_active_membership(business_id))
    or (current_setting('request.sales_internal_operation',true) in ('sales.inspect-return','sales.approve-refund','sales.reject-refund')
        and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]))));
create policy outbox_insert_returns on public.outbox_events for insert to inventory_app with check(
  current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.inspect-return','sales.request-refund','sales.approve-refund','sales.reject-refund')
  and operation_namespace=current_setting('request.sales_internal_operation',true) and actor_id=auth.uid()
  and ((current_setting('request.sales_internal_operation',true) in ('sales.create-return','sales.receive-return','sales.request-refund')
        and public.current_user_has_active_membership(business_id))
    or (current_setting('request.sales_internal_operation',true) in ('sales.inspect-return','sales.approve-refund','sales.reject-refund')
        and public.current_user_has_any_business_role(business_id,array['OWNER','MANAGER']::public.business_membership_role[]))));

comment on table public.refunds is 'Immutable completed Order-linked refunds. Gross Payments, collection status and outstanding AR do not change.';
comment on table public.return_items is 'Fixed whole-item or whole-Bundle quantities: RECORDED -> RECEIVED -> INSPECTED. Only sellable inspection restocks Inventory.';
