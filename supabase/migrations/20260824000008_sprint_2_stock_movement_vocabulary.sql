-- Replace the temporary Sprint 2 movement labels with the frozen audit
-- vocabulary. Existing rows are classified by their persisted delta before
-- the enum is recreated, so historical audit facts remain intact.

alter table public.stock_movements
  alter column movement_type type text
  using movement_type::text;

update public.stock_movements
   set movement_type = case
     when movement_type = 'STOCK_ADJUSTED' and quantity_delta > 0 then 'ADJUSTMENT_GAIN'
     when movement_type = 'STOCK_ADJUSTED' and quantity_delta < 0 then 'ADJUSTMENT_LOSS'
     when movement_type = 'STOCK_CONSUMED' then 'SALE_SHIPMENT'
     else movement_type
   end;

do $$
begin
  if exists (
    select 1
      from public.stock_movements
     where movement_type not in (
       'STOCK_RECEIVED',
       'ADJUSTMENT_GAIN',
       'ADJUSTMENT_LOSS',
       'DAMAGE',
       'SALE_SHIPMENT'
     )
  ) then
    raise exception 'stock_movements contains an unsupported movement vocabulary value';
  end if;
end;
$$;

drop type public.stock_movement_type;

create type public.stock_movement_type as enum (
  'STOCK_RECEIVED',
  'ADJUSTMENT_GAIN',
  'ADJUSTMENT_LOSS',
  'DAMAGE',
  'SALE_SHIPMENT'
);

alter table public.stock_movements
  alter column movement_type type public.stock_movement_type
  using movement_type::public.stock_movement_type;
