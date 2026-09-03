-- Sprint 3G later Wholesale payment collection.
--
-- This is forward-only. Existing Sales migrations remain immutable. The
-- operation-specific policy and trigger keep actual Payment insertion behind
-- the trusted RecordOrderPayment server marker and prevent an overpayment even
-- if a second trusted connection attempts a direct marker-backed insert.

create or replace function public.guard_wholesale_payment_insert()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  target_order public.orders%rowtype;
  operation text := current_setting('request.sales_internal_operation', true);
  paid_before numeric := 0;
begin
  select *
    into target_order
    from public.orders
   where orders.id = new.order_id
     and orders.business_id = new.business_id
   for update;

  if found and target_order.channel = 'WHOLESALE'::public.sales_channel then
    if operation = 'sales.create-wholesale-order' then
      if new.recorded_by <> auth.uid()
         or not public.current_user_has_any_business_role(
           new.business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
         ) then
        raise exception using errcode = '23514', message = 'Wholesale payment insert is not authorized';
      end if;
    elsif operation = 'sales.record-order-payment' then
      if new.recorded_by <> auth.uid()
         or target_order.payment_terms not in ('COD'::public.payment_terms, 'CREDIT_AR'::public.payment_terms)
         or target_order.fulfillment_status not in ('RESERVED'::public.order_fulfillment_status, 'FULFILLED'::public.order_fulfillment_status)
         or not public.current_user_has_any_business_role(
           new.business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
         ) then
        raise exception using errcode = '23514', message = 'Wholesale payment collection is not authorized';
      end if;

      select coalesce(sum(amount_minor), 0)
        into paid_before
        from public.payments
       where payments.business_id = new.business_id
         and payments.order_id = new.order_id;

      if new.amount_minor <= 0
         or new.amount_minor::numeric > target_order.total_amount_minor::numeric - paid_before then
        raise exception using errcode = '23514', message = 'Wholesale payment exceeds outstanding balance';
      end if;
    else
      raise exception using errcode = '23514', message = 'Wholesale payment operation marker is invalid';
    end if;
  end if;
  return new;
end;
$$;

-- A separate permissive policy is intentionally narrow. The pre-existing
-- policies continue to cover CompletePhysicalSale and initial Wholesale
-- creation; none of them grants generic authenticated Payment insertion.
create policy payments_insert_record_order_payment
  on public.payments for insert to inventory_app
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.record-order-payment'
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
         and orders.payment_terms in ('COD'::public.payment_terms, 'CREDIT_AR'::public.payment_terms)
         and orders.fulfillment_status in ('RESERVED'::public.order_fulfillment_status, 'FULFILLED'::public.order_fulfillment_status)
    )
  );

-- PostgreSQL applies the UPDATE policy to SELECT ... FOR UPDATE. The
-- RecordOrderPayment command needs to lock the parent Order before deriving
-- the outstanding balance, but the payment marker must not authorize an
-- order UPDATE. USING exposes only the lockable row; WITH CHECK keeps the
-- marker from becoming an order-mutation capability.
create policy orders_lock_record_payment
  on public.orders for update to inventory_app
  using (
    current_setting('request.sales_internal_operation', true) = 'sales.record-order-payment'
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
  )
  with check (false);

revoke insert on public.payments from anon, authenticated;

comment on policy payments_insert_record_order_payment on public.payments is
  'Only the trusted sales.record-order-payment marker may append Owner/Manager actual Payments to eligible Wholesale Orders.';
