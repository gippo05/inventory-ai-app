-- Direct application roles have no DELETE privilege on Sales tables. Tenant
-- root cleanup is therefore allowed to cascade while surviving completed rows
-- remain update-immutable through the application boundary.

drop trigger orders_reject_completed_physical_mutation on public.orders;
drop trigger order_items_reject_physical_mutation on public.order_items;
drop trigger payments_reject_physical_mutation on public.payments;

create trigger orders_reject_completed_physical_mutation
  before update on public.orders
  for each row execute function public.reject_completed_physical_order_mutation();
create trigger order_items_reject_physical_mutation
  before update on public.order_items
  for each row execute function public.reject_physical_order_item_mutation();
create trigger payments_reject_physical_mutation
  before update on public.payments
  for each row execute function public.reject_physical_payment_mutation();
