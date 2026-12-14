-- Sprint 4D: make the shared Order lock explicit for every refund decision.
-- Application commands already lock Order before RefundRequest. This trigger
-- preserves that parent-before-child order for marker-backed SQL as well,
-- before the existing lifecycle guard runs.
create function public.lock_refund_request_order_before_update()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  perform 1
    from public.orders
   where id = old.order_id
     and business_id = old.business_id
     and location_id = old.location_id
   for update;
  if not found then
    raise exception using errcode = '23514', message = 'Refund request parent Order is invalid';
  end if;
  return new;
end;
$$;

-- Trigger names are ordered alphabetically by PostgreSQL. The `before` name
-- keeps the parent lock ahead of refund_requests_guard's child transition.
create trigger refund_requests_before_parent_lock
  before update on public.refund_requests
  for each row execute function public.lock_refund_request_order_before_update();

revoke all on function public.lock_refund_request_order_before_update() from public, anon, authenticated, inventory_app;

comment on function public.lock_refund_request_order_before_update() is
  'Locks the authoritative Order before a RefundRequest decision so direct marker-backed decisions share the payment/refund lock order.';
