-- A tenant-root deletion is administrative aggregate cleanup. It is distinct
-- from mutating a surviving completed sale and must not be blocked by the
-- historical immutability triggers.

alter table public.orders
  drop constraint orders_business_id_fkey,
  add constraint orders_business_id_fkey
    foreign key (business_id) references public.businesses(id) on delete cascade;

alter table public.order_items
  drop constraint order_items_order_business_fk,
  add constraint order_items_order_business_fk
    foreign key (order_id, business_id)
    references public.orders(id, business_id) on delete cascade;

alter table public.payments
  drop constraint payments_order_business_fk,
  add constraint payments_order_business_fk
    foreign key (order_id, business_id)
    references public.orders(id, business_id) on delete cascade;
