-- Sprint 3A Catalog pricing evolution.
-- The former Default price is the approved historical Retail price. Existing
-- values and history rows are renamed in place; no Technician value is
-- fabricated for existing Products or Bundles.

alter table public.catalog_price_history
  drop constraint catalog_price_history_kind_target;

alter table public.catalog_price_history
  alter column price_kind type text using price_kind::text;

update public.catalog_price_history
   set price_kind = case price_kind
     when 'PRODUCT_DEFAULT_PRICE' then 'PRODUCT_RETAIL_PRICE'
     when 'BUNDLE_DEFAULT_PRICE' then 'BUNDLE_RETAIL_PRICE'
     else price_kind
   end;

drop type public.catalog_price_kind;
create type public.catalog_price_kind as enum (
  'PRODUCT_COST',
  'PRODUCT_RETAIL_PRICE',
  'PRODUCT_TECHNICIAN_PRICE',
  'BUNDLE_RETAIL_PRICE',
  'BUNDLE_TECHNICIAN_PRICE'
);

alter table public.catalog_price_history
  alter column price_kind type public.catalog_price_kind using price_kind::public.catalog_price_kind;

grant usage on type public.catalog_price_kind to authenticated, inventory_app;

alter table public.products
  rename column current_default_price_minor to current_retail_price_minor;
alter table public.products
  rename column current_default_price_currency to current_retail_price_currency;
alter table public.products
  add column current_technician_price_minor bigint,
  add column current_technician_price_currency varchar(3);

alter table public.bundles
  rename column current_default_price_minor to current_retail_price_minor;
alter table public.bundles
  rename column current_default_price_currency to current_retail_price_currency;
alter table public.bundles
  add column current_technician_price_minor bigint,
  add column current_technician_price_currency varchar(3);

alter table public.products
  drop constraint products_default_price_pair,
  drop constraint products_nonnegative_default_price,
  drop constraint products_money_same_currency,
  add constraint products_retail_price_pair check (
    (current_retail_price_minor is null) = (current_retail_price_currency is null)
  ),
  add constraint products_technician_price_pair check (
    (current_technician_price_minor is null) = (current_technician_price_currency is null)
  ),
  add constraint products_technician_price_currency_format check (
    current_technician_price_currency is null or current_technician_price_currency ~ '^[A-Z]{3}$'
  ),
  add constraint products_cost_operating_currency check (
    current_cost_currency is null or current_cost_currency = 'PHP'
  ),
  add constraint products_retail_operating_currency check (
    current_retail_price_currency is null or current_retail_price_currency = 'PHP'
  ),
  add constraint products_technician_operating_currency check (
    current_technician_price_currency is null or current_technician_price_currency = 'PHP'
  ),
  add constraint products_nonnegative_retail_price check (
    current_retail_price_minor is null or current_retail_price_minor >= 0
  ),
  add constraint products_nonnegative_technician_price check (
    current_technician_price_minor is null or current_technician_price_minor >= 0
  ),
  add constraint products_money_same_currency check (
    (current_cost_currency is null or current_retail_price_currency is null or current_cost_currency = current_retail_price_currency)
    and (current_cost_currency is null or current_technician_price_currency is null or current_cost_currency = current_technician_price_currency)
    and (current_retail_price_currency is null or current_technician_price_currency is null or current_retail_price_currency = current_technician_price_currency)
  );

alter table public.bundles
  drop constraint bundles_default_price_pair,
  drop constraint bundles_nonnegative_default_price,
  add constraint bundles_retail_price_pair check (
    (current_retail_price_minor is null) = (current_retail_price_currency is null)
  ),
  add constraint bundles_technician_price_pair check (
    (current_technician_price_minor is null) = (current_technician_price_currency is null)
  ),
  add constraint bundles_technician_price_currency_format check (
    current_technician_price_currency is null or current_technician_price_currency ~ '^[A-Z]{3}$'
  ),
  add constraint bundles_retail_operating_currency check (
    current_retail_price_currency is null or current_retail_price_currency = 'PHP'
  ),
  add constraint bundles_technician_operating_currency check (
    current_technician_price_currency is null or current_technician_price_currency = 'PHP'
  ),
  add constraint bundles_nonnegative_retail_price check (
    current_retail_price_minor is null or current_retail_price_minor >= 0
  ),
  add constraint bundles_nonnegative_technician_price check (
    current_technician_price_minor is null or current_technician_price_minor >= 0
  ),
  add constraint bundles_money_same_currency check (
    current_retail_price_currency is null
    or current_technician_price_currency is null
    or current_retail_price_currency = current_technician_price_currency
  );

alter table public.catalog_price_history
  add constraint catalog_price_history_kind_target check (
    (product_id is not null and price_kind in ('PRODUCT_COST', 'PRODUCT_RETAIL_PRICE', 'PRODUCT_TECHNICIAN_PRICE'))
    or (bundle_id is not null and price_kind in ('BUNDLE_RETAIL_PRICE', 'BUNDLE_TECHNICIAN_PRICE'))
  ),
  add constraint catalog_price_history_operating_currency check (
    currency is null or currency = 'PHP'
  );

do $$
begin
  if exists (
    select 1 from public.products
     where current_cost_currency is not null and current_cost_currency <> 'PHP'
        or current_retail_price_currency is not null and current_retail_price_currency <> 'PHP'
        or current_technician_price_currency is not null and current_technician_price_currency <> 'PHP'
  ) or exists (
    select 1 from public.bundles
     where current_retail_price_currency is not null and current_retail_price_currency <> 'PHP'
        or current_technician_price_currency is not null and current_technician_price_currency <> 'PHP'
  ) then
    raise exception 'Catalog contains non-PHP internal monetary values; architecture-owner review is required';
  end if;
end;
$$;

create or replace function public.record_catalog_price_history()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if tg_table_name = 'products' then
    if (tg_op = 'INSERT' and new.current_cost_minor is not null) or (
      tg_op = 'UPDATE' and (
        old.current_cost_minor is distinct from new.current_cost_minor
        or old.current_cost_currency is distinct from new.current_cost_currency
      )
    ) then
      insert into public.catalog_price_history (business_id, product_id, price_kind, amount_minor, currency)
      values (new.business_id, new.id, 'PRODUCT_COST', new.current_cost_minor, new.current_cost_currency);
    end if;
    if (tg_op = 'INSERT' and new.current_retail_price_minor is not null) or (
      tg_op = 'UPDATE' and (
        old.current_retail_price_minor is distinct from new.current_retail_price_minor
        or old.current_retail_price_currency is distinct from new.current_retail_price_currency
      )
    ) then
      insert into public.catalog_price_history (business_id, product_id, price_kind, amount_minor, currency)
      values (new.business_id, new.id, 'PRODUCT_RETAIL_PRICE', new.current_retail_price_minor, new.current_retail_price_currency);
    end if;
    if (tg_op = 'INSERT' and new.current_technician_price_minor is not null) or (
      tg_op = 'UPDATE' and (
        old.current_technician_price_minor is distinct from new.current_technician_price_minor
        or old.current_technician_price_currency is distinct from new.current_technician_price_currency
      )
    ) then
      insert into public.catalog_price_history (business_id, product_id, price_kind, amount_minor, currency)
      values (new.business_id, new.id, 'PRODUCT_TECHNICIAN_PRICE', new.current_technician_price_minor, new.current_technician_price_currency);
    end if;
  else
    if (tg_op = 'INSERT' and new.current_retail_price_minor is not null) or (
      tg_op = 'UPDATE' and (
        old.current_retail_price_minor is distinct from new.current_retail_price_minor
        or old.current_retail_price_currency is distinct from new.current_retail_price_currency
      )
    ) then
      insert into public.catalog_price_history (business_id, bundle_id, price_kind, amount_minor, currency)
      values (new.business_id, new.id, 'BUNDLE_RETAIL_PRICE', new.current_retail_price_minor, new.current_retail_price_currency);
    end if;
    if (tg_op = 'INSERT' and new.current_technician_price_minor is not null) or (
      tg_op = 'UPDATE' and (
        old.current_technician_price_minor is distinct from new.current_technician_price_minor
        or old.current_technician_price_currency is distinct from new.current_technician_price_currency
      )
    ) then
      insert into public.catalog_price_history (business_id, bundle_id, price_kind, amount_minor, currency)
      values (new.business_id, new.id, 'BUNDLE_TECHNICIAN_PRICE', new.current_technician_price_minor, new.current_technician_price_currency);
    end if;
  end if;
  return new;
end;
$$;

create or replace trigger products_record_price_history
  after insert or update of current_cost_minor, current_cost_currency,
    current_retail_price_minor, current_retail_price_currency,
    current_technician_price_minor, current_technician_price_currency
  on public.products
  for each row execute function public.record_catalog_price_history();

create or replace trigger bundles_record_price_history
  after insert or update of current_retail_price_minor, current_retail_price_currency,
    current_technician_price_minor, current_technician_price_currency
  on public.bundles
  for each row execute function public.record_catalog_price_history();

comment on table public.catalog_price_history is
  'Append-only history of internal Catalog cost, Retail, and Technician prices. Existing default-price facts are Retail.';
