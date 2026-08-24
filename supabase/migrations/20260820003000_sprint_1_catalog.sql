-- Sprint 1 Catalog persistence, pricing history, media metadata, and RLS.
-- Catalog owns sellable definitions. It intentionally owns no Inventory
-- quantities, reservations, marketplace identity, or provider media URLs.

create type public.catalog_item_status as enum ('ACTIVE', 'INACTIVE');
create type public.catalog_price_kind as enum (
  'PRODUCT_COST',
  'PRODUCT_DEFAULT_PRICE',
  'BUNDLE_DEFAULT_PRICE'
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  sku text not null check (length(btrim(sku)) > 0),
  sku_normalized text not null,
  name text not null check (length(btrim(name)) > 0),
  category text not null check (length(btrim(category)) > 0),
  status public.catalog_item_status not null default 'ACTIVE',
  current_cost_minor bigint,
  current_cost_currency varchar(3),
  current_default_price_minor bigint,
  current_default_price_currency varchar(3),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint products_id_business_key unique (id, business_id),
  constraint products_cost_pair check (
    (current_cost_minor is null) = (current_cost_currency is null)
  ),
  constraint products_default_price_pair check (
    (current_default_price_minor is null) = (current_default_price_currency is null)
  ),
  constraint products_nonnegative_cost check (
    current_cost_minor is null or current_cost_minor >= 0
  ),
  constraint products_nonnegative_default_price check (
    current_default_price_minor is null or current_default_price_minor >= 0
  ),
  constraint products_cost_currency_format check (
    current_cost_currency is null or current_cost_currency ~ '^[A-Z]{3}$'
  ),
  constraint products_default_price_currency_format check (
    current_default_price_currency is null or current_default_price_currency ~ '^[A-Z]{3}$'
  ),
  constraint products_money_same_currency check (
    current_cost_currency is null
    or current_default_price_currency is null
    or current_cost_currency = current_default_price_currency
  ),
  constraint products_archive_requires_inactive check (
    archived_at is null or status = 'INACTIVE'
  )
);

create unique index products_business_sku_normalized_key
  on public.products (business_id, sku_normalized);
create index products_business_id_idx on public.products (business_id);

create table public.bundles (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  sku text not null check (length(btrim(sku)) > 0),
  sku_normalized text not null,
  name text not null check (length(btrim(name)) > 0),
  status public.catalog_item_status not null default 'ACTIVE',
  current_default_price_minor bigint,
  current_default_price_currency varchar(3),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bundles_id_business_key unique (id, business_id),
  constraint bundles_default_price_pair check (
    (current_default_price_minor is null) = (current_default_price_currency is null)
  ),
  constraint bundles_nonnegative_default_price check (
    current_default_price_minor is null or current_default_price_minor >= 0
  ),
  constraint bundles_default_price_currency_format check (
    current_default_price_currency is null or current_default_price_currency ~ '^[A-Z]{3}$'
  ),
  constraint bundles_archive_requires_inactive check (
    archived_at is null or status = 'INACTIVE'
  )
);

create unique index bundles_business_sku_normalized_key
  on public.bundles (business_id, sku_normalized);
create index bundles_business_id_idx on public.bundles (business_id);

-- A SKU is unique across all internal sellable kinds, not merely within one
-- table. The transaction advisory lock closes the Product-vs-Bundle race.
create or replace function public.normalize_and_guard_catalog_sku()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  -- This function runs as its owner so it can compare Products and Bundles
  -- without recursive RLS. Authorize the requested tenant before consulting
  -- either table; otherwise a rejected foreign-tenant write could reveal
  -- whether a normalized SKU already exists there.
  if not public.current_user_has_any_business_role(
    new.business_id,
    array['OWNER', 'MANAGER']::public.business_membership_role[]
  ) then
    raise exception using errcode = '42501', message = 'catalog mutation not authorized';
  end if;

  new.sku_normalized := lower(btrim(regexp_replace(new.sku, '\s+', ' ', 'g')));
  if length(new.sku_normalized) = 0 then
    raise exception using errcode = '23514', message = 'catalog SKU must not be blank';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(new.business_id::text || ':' || new.sku_normalized, 0)
  );

  if tg_table_name = 'products' then
    if exists (
      select 1 from public.bundles
       where business_id = new.business_id
         and sku_normalized = new.sku_normalized
    ) then
      raise exception using errcode = '23505', message = 'catalog SKU already exists for Business';
    end if;
  elsif exists (
    select 1 from public.products
     where business_id = new.business_id
       and sku_normalized = new.sku_normalized
  ) then
    raise exception using errcode = '23505', message = 'catalog SKU already exists for Business';
  end if;

  return new;
end;
$$;

revoke all on function public.normalize_and_guard_catalog_sku() from public, anon, authenticated, inventory_app;

create trigger products_normalize_and_guard_sku
  before insert or update of sku, sku_normalized, business_id on public.products
  for each row execute function public.normalize_and_guard_catalog_sku();

create trigger bundles_normalize_and_guard_sku
  before insert or update of sku, sku_normalized, business_id on public.bundles
  for each row execute function public.normalize_and_guard_catalog_sku();

-- Catalog items are archived while their Business exists. Tenant-root
-- administrative deletion may cascade only after any external media objects
-- have been removed through the storage lifecycle.
create or replace function public.reject_live_catalog_item_delete()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (select 1 from public.businesses where id = old.business_id) then
    raise exception using errcode = '23514', message = 'Catalog items are archived, not deleted';
  end if;
  return old;
end;
$$;

revoke all on function public.reject_live_catalog_item_delete() from public, anon, authenticated, inventory_app;

create trigger products_reject_live_delete
  before delete on public.products
  for each row execute function public.reject_live_catalog_item_delete();

create trigger bundles_reject_live_delete
  before delete on public.bundles
  for each row execute function public.reject_live_catalog_item_delete();

create table public.bundle_components (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  bundle_id uuid not null,
  product_id uuid not null,
  required_quantity bigint not null check (required_quantity > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bundle_components_bundle_business_fk
    foreign key (bundle_id, business_id)
    references public.bundles(id, business_id) on delete cascade,
  constraint bundle_components_product_business_fk
    foreign key (product_id, business_id)
    references public.products(id, business_id) on delete restrict,
  constraint bundle_components_bundle_product_key unique (bundle_id, product_id)
);

create index bundle_components_business_id_idx on public.bundle_components (business_id);
create index bundle_components_product_id_idx on public.bundle_components (product_id);

create table public.product_images (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid not null,
  object_key text not null unique,
  content_type text not null check (content_type = 'image/webp'),
  byte_length bigint not null check (byte_length > 0),
  width integer not null check (width between 1 and 2000),
  height integer not null check (height between 1 and 2000),
  sha256 varchar(64) not null check (sha256 ~ '^[0-9a-f]{64}$'),
  sort_order smallint not null check (sort_order between 0 and 7),
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  constraint product_images_product_business_fk
    foreign key (product_id, business_id)
    references public.products(id, business_id) on delete cascade,
  constraint product_images_product_sort_order_key unique (product_id, sort_order),
  constraint product_images_object_key_shape check (
    object_key = 'business/' || business_id::text ||
      '/catalog/products/' || product_id::text ||
      '/images/' || id::text || '.webp'
  )
);

create unique index product_images_one_primary_per_product
  on public.product_images (product_id)
  where is_primary;
create index product_images_business_id_idx on public.product_images (business_id);
create index product_images_product_id_idx on public.product_images (product_id);

create or replace function public.require_business_media_cleanup()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if exists (select 1 from public.product_images where business_id = old.id) then
    raise exception using errcode = '23514', message = 'Business ProductImages require object cleanup before deletion';
  end if;
  return old;
end;
$$;

revoke all on function public.require_business_media_cleanup() from public, anon, authenticated, inventory_app;

create trigger businesses_require_media_cleanup
  before delete on public.businesses
  for each row execute function public.require_business_media_cleanup();

-- ProductImage identity and object ownership are immutable. Ordering and the
-- primary flag remain mutable together inside a short caller-owned transaction.
create or replace function public.protect_product_image_identity()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if old.id is distinct from new.id
     or old.business_id is distinct from new.business_id
     or old.product_id is distinct from new.product_id
     or old.object_key is distinct from new.object_key
     or old.content_type is distinct from new.content_type
     or old.byte_length is distinct from new.byte_length
     or old.width is distinct from new.width
     or old.height is distinct from new.height
     or old.sha256 is distinct from new.sha256
     or old.created_at is distinct from new.created_at then
    raise exception using errcode = '23514', message = 'ProductImage identity and normalized object metadata are immutable';
  end if;
  return new;
end;
$$;

revoke all on function public.protect_product_image_identity() from public, anon, authenticated, inventory_app;

create trigger product_images_protect_identity
  before update on public.product_images
  for each row execute function public.protect_product_image_identity();

-- Deferred validation observes the final collection after atomic reorder or
-- primary replacement. A cascaded Product deletion is skipped after its parent
-- disappears, avoiding an invalid transient empty-collection failure.
create or replace function public.validate_product_image_collection()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  target_product_id uuid;
  image_count integer;
  primary_count integer;
  minimum_order integer;
  maximum_order integer;
begin
  if tg_op = 'DELETE' then
    target_product_id := old.product_id;
  else
    target_product_id := new.product_id;
  end if;
  if not exists (select 1 from public.products where id = target_product_id) then
    return null;
  end if;

  -- Serialize the commit-time collection check with other image writers that
  -- follow the required Product-scoped locking protocol.
  perform 1 from public.products where id = target_product_id for update;

  select count(*)::integer,
         count(*) filter (where is_primary)::integer,
         min(sort_order)::integer,
         max(sort_order)::integer
    into image_count, primary_count, minimum_order, maximum_order
    from public.product_images
   where product_id = target_product_id;

  if image_count = 0 then
    return null;
  end if;
  if image_count > 8 then
    raise exception using errcode = '23514', message = 'Product may have at most eight images';
  end if;
  if primary_count <> 1 then
    raise exception using errcode = '23514', message = 'Product images require exactly one primary image';
  end if;
  if minimum_order <> 0 or maximum_order <> image_count - 1 then
    raise exception using errcode = '23514', message = 'Product image ordering must be contiguous from zero';
  end if;
  return null;
end;
$$;

revoke all on function public.validate_product_image_collection() from public, anon, authenticated, inventory_app;

create constraint trigger product_images_validate_collection
  after insert or update or delete on public.product_images
  deferrable initially deferred
  for each row execute function public.validate_product_image_collection();

-- Price history is append-only and trigger-managed. It records every current
-- Catalog monetary value at creation and every subsequent change.
create table public.catalog_price_history (
  id uuid primary key default gen_random_uuid(),
  revision bigint generated always as identity unique,
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid,
  bundle_id uuid,
  price_kind public.catalog_price_kind not null,
  amount_minor bigint check (amount_minor is null or amount_minor >= 0),
  currency varchar(3) check (currency is null or currency ~ '^[A-Z]{3}$'),
  changed_by uuid not null default auth.uid() references auth.users(id) on delete restrict,
  effective_at timestamptz not null default now(),
  constraint catalog_price_history_exact_target check (
    ((product_id is not null)::integer + (bundle_id is not null)::integer) = 1
  ),
  constraint catalog_price_history_money_pair check (
    (amount_minor is null) = (currency is null)
  ),
  constraint catalog_price_history_kind_target check (
    (product_id is not null and price_kind in ('PRODUCT_COST', 'PRODUCT_DEFAULT_PRICE'))
    or (bundle_id is not null and price_kind = 'BUNDLE_DEFAULT_PRICE')
  ),
  constraint catalog_price_history_product_business_fk
    foreign key (product_id, business_id)
    references public.products(id, business_id) on delete restrict,
  constraint catalog_price_history_bundle_business_fk
    foreign key (bundle_id, business_id)
    references public.bundles(id, business_id) on delete restrict
);

create index catalog_price_history_business_time_idx
  on public.catalog_price_history (business_id, effective_at desc, revision desc);
create index catalog_price_history_product_time_idx
  on public.catalog_price_history (product_id, effective_at desc, revision desc)
  where product_id is not null;
create index catalog_price_history_bundle_time_idx
  on public.catalog_price_history (bundle_id, effective_at desc, revision desc)
  where bundle_id is not null;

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
      insert into public.catalog_price_history (
        business_id, product_id, price_kind, amount_minor, currency
      ) values (
        new.business_id, new.id, 'PRODUCT_COST', new.current_cost_minor, new.current_cost_currency
      );
    end if;
    if (tg_op = 'INSERT' and new.current_default_price_minor is not null) or (
      tg_op = 'UPDATE' and (
        old.current_default_price_minor is distinct from new.current_default_price_minor
        or old.current_default_price_currency is distinct from new.current_default_price_currency
      )
    ) then
      insert into public.catalog_price_history (
        business_id, product_id, price_kind, amount_minor, currency
      ) values (
        new.business_id, new.id, 'PRODUCT_DEFAULT_PRICE',
        new.current_default_price_minor, new.current_default_price_currency
      );
    end if;
  elsif (tg_op = 'INSERT' and new.current_default_price_minor is not null) or (
    tg_op = 'UPDATE' and (
      old.current_default_price_minor is distinct from new.current_default_price_minor
      or old.current_default_price_currency is distinct from new.current_default_price_currency
    )
  ) then
    insert into public.catalog_price_history (
      business_id, bundle_id, price_kind, amount_minor, currency
    ) values (
      new.business_id, new.id, 'BUNDLE_DEFAULT_PRICE',
      new.current_default_price_minor, new.current_default_price_currency
    );
  end if;
  return new;
end;
$$;

revoke all on function public.record_catalog_price_history() from public, anon, authenticated, inventory_app;

create trigger products_record_price_history
  after insert or update of current_cost_minor, current_cost_currency,
    current_default_price_minor, current_default_price_currency
  on public.products
  for each row execute function public.record_catalog_price_history();

create trigger bundles_record_price_history
  after insert or update of current_default_price_minor, current_default_price_currency
  on public.bundles
  for each row execute function public.record_catalog_price_history();

create or replace function public.reject_catalog_price_history_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  -- Tenant-root deletion is an administrative cascade across the whole
  -- Business aggregate, not a rewrite of surviving financial history.
  if tg_op = 'DELETE'
     and not exists (select 1 from public.businesses where id = old.business_id) then
    return old;
  end if;
  raise exception using errcode = '23514', message = 'Catalog price history is append-only';
end;
$$;

revoke all on function public.reject_catalog_price_history_mutation() from public, anon, authenticated, inventory_app;

create trigger catalog_price_history_reject_mutation
  before update or delete on public.catalog_price_history
  for each row execute function public.reject_catalog_price_history_mutation();

comment on table public.products is 'Catalog-owned physical sellable definitions; contains no stock quantities.';
comment on table public.bundles is 'Catalog-owned virtual sellable definitions; contains no independent stock quantities.';
comment on table public.bundle_components is 'Catalog Bundle requirements only; Inventory supplies availability separately.';
comment on table public.product_images is 'Provider-neutral immutable object identity and normalized image metadata.';
comment on table public.catalog_price_history is 'Append-only history of internal Catalog cost and default/store prices.';

-- Catalog grants are deliberately narrower than table-owner access. History is
-- written only by the price-recording trigger.
revoke all on public.products, public.bundles, public.bundle_components,
  public.product_images, public.catalog_price_history
from anon, authenticated, inventory_app;

grant select, insert, update on public.products, public.bundles
to authenticated, inventory_app;
grant select, insert, update, delete on public.bundle_components
to authenticated, inventory_app;
grant select on public.product_images to authenticated, inventory_app;
grant insert, update, delete on public.product_images to inventory_app;
grant select on public.catalog_price_history to authenticated, inventory_app;
grant usage on type public.catalog_item_status, public.catalog_price_kind
to authenticated, inventory_app;

alter table public.products enable row level security;
alter table public.bundles enable row level security;
alter table public.bundle_components enable row level security;
alter table public.product_images enable row level security;
alter table public.catalog_price_history enable row level security;

create policy products_select_active_member
  on public.products for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy products_insert_manager_or_owner
  on public.products for insert to authenticated, inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy products_update_manager_or_owner
  on public.products for update to authenticated, inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundles_select_active_member
  on public.bundles for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy bundles_insert_manager_or_owner
  on public.bundles for insert to authenticated, inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundles_update_manager_or_owner
  on public.bundles for update to authenticated, inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundle_components_select_active_member
  on public.bundle_components for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy bundle_components_insert_manager_or_owner
  on public.bundle_components for insert to authenticated, inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundle_components_update_manager_or_owner
  on public.bundle_components for update to authenticated, inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundle_components_delete_manager_or_owner
  on public.bundle_components for delete to authenticated, inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy product_images_select_active_member
  on public.product_images for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
create policy product_images_insert_manager_or_owner
  on public.product_images for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy product_images_update_manager_or_owner
  on public.product_images for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy product_images_delete_manager_or_owner
  on public.product_images for delete to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy catalog_price_history_select_active_member
  on public.catalog_price_history for select to authenticated, inventory_app
  using (public.current_user_has_active_membership(business_id));
