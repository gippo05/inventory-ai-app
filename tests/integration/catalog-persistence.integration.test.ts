import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";

type QueryClient = TransactionSql;

describe("Catalog persistence, RLS, and image concurrency", () => {
  let connection: DatabaseConnection | undefined;
  let runtimeConnection: DatabaseConnection | undefined;
  let runtimeRoleName = "";
  const ownerActor = randomUUID();
  const managerActor = randomUUID();
  const cashierActor = randomUUID();
  const foreignActor = randomUUID();
  const business = randomUUID();
  const foreignBusiness = randomUUID();

  function database(): DatabaseConnection {
    if (!connection) throw new Error("Database connection is not initialized");
    return connection;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtimeConnection) throw new Error("Catalog runtime database is not initialized");
    return runtimeConnection;
  }

  async function asAuthenticatedActor<T>(
    actorId: string,
    work: (client: QueryClient) => Promise<T>,
  ): Promise<T> {
    return database().sql.begin(async (client) => {
      await client.unsafe("set local role authenticated");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    }) as Promise<T>;
  }

  async function asInventoryActor<T>(
    actorId: string,
    work: (client: QueryClient) => Promise<T>,
  ): Promise<T> {
    return runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    }) as Promise<T>;
  }

  function productImageValues(productId: string, position: number, primary = false) {
    const imageId = randomUUID();
    return {
      imageId,
      parameters: [
        imageId,
        business,
        productId,
        `business/${business}/catalog/products/${productId}/images/${imageId}.webp`,
        position,
        primary,
      ],
    };
  }

  async function insertProduct(
    client: QueryClient,
    productId: string,
    sku: string,
    name = "Test Product",
  ): Promise<void> {
    await client.unsafe(
      `insert into public.products (
        id, business_id, sku, sku_normalized, name, category, status
      ) values ($1::uuid, $2::uuid, $3, 'ignored-by-trigger', $4, 'General', 'ACTIVE')`,
      [productId, business, sku, name],
    );
  }

  async function insertImage(
    client: QueryClient,
    productId: string,
    position: number,
    primary = false,
  ): Promise<void> {
    const values = productImageValues(productId, position, primary);
    await client.unsafe(
      `insert into public.product_images (
        id, business_id, product_id, object_key, content_type,
        byte_length, width, height, sha256, sort_order, is_primary
      ) values ($1::uuid, $2::uuid, $3::uuid, $4, 'image/webp',
        128, 100, 100, repeat('a', 64), $5, $6)`,
      values.parameters,
    );
  }

  beforeAll(async () => {
    connection = createDatabaseConnection(undefined, { max: 4 });
    try {
      const migration = await connection.sql`
        select to_regclass('public.products') as products,
               to_regclass('public.bundles') as bundles,
               to_regclass('public.bundle_components') as components,
               to_regclass('public.product_images') as images,
               to_regclass('public.catalog_price_history') as prices
      `;
      if (Object.values(migration[0] ?? {}).some((value) => !value)) {
        throw new Error("Sprint 1 Catalog migration is not applied. Run the orchestrator-owned db:reset first.");
      }

      for (const [id, label] of [
        [ownerActor, "owner"],
        [managerActor, "manager"],
        [cashierActor, "cashier"],
        [foreignActor, "foreign"],
      ]) {
        await connection.sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${id}::uuid, 'authenticated', 'authenticated',
            ${`catalog-${label}-${id}@example.test`}, now(), now(), now(),
            '{}'::jsonb, '{}'::jsonb
          )
        `;
      }
      await connection.sql`
        insert into public.businesses (id, name, created_by)
        values
          (${business}::uuid, 'Catalog Business', ${ownerActor}::uuid),
          (${foreignBusiness}::uuid, 'Foreign Catalog Business', ${foreignActor}::uuid)
      `;
      for (const [owner, ownerBusiness] of [
        [ownerActor, business],
        [foreignActor, foreignBusiness],
      ]) {
        await connection.sql.begin(async (client) => {
          await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [owner]);
          await client.unsafe(
            `insert into public.business_memberships (business_id, user_id, role, is_active)
             values ($1::uuid, $2::uuid, 'OWNER', true)`,
            [ownerBusiness, owner],
          );
        });
      }
      await connection.sql`
        insert into public.business_memberships (business_id, user_id, role, is_active)
        values
          (${business}::uuid, ${managerActor}::uuid, 'MANAGER', true),
          (${business}::uuid, ${cashierActor}::uuid, 'CASHIER', true)
      `;
      runtimeRoleName = `catalog_persistence_runtime_${randomUUID().replaceAll("-", "")}`;
      const runtimePassword = randomUUID();
      await connection.sql.unsafe(
        `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${runtimePassword}'`,
      );
      await connection.sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtimeConnection = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRoleName}:${runtimePassword}@127.0.0.1:54322/postgres`,
        { max: 3 },
      );
    } catch (error) {
      await runtimeConnection?.close();
      runtimeConnection = undefined;
      if (runtimeRoleName) await connection.sql.unsafe(`drop role if exists ${runtimeRoleName}`);
      await connection.sql`delete from public.businesses where id in (${business}::uuid, ${foreignBusiness}::uuid)`;
      await connection.sql`delete from auth.users where id in (
        ${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid, ${foreignActor}::uuid
      )`;
      await connection.close();
      connection = undefined;
      throw new Error(`Local PostgreSQL Catalog setup failed: ${String(error)}`);
    }
  });

  afterAll(async () => {
    if (!connection) return;
    await runtimeConnection?.close();
    runtimeConnection = undefined;
    await connection.sql`delete from public.product_images where business_id in (${business}::uuid, ${foreignBusiness}::uuid)`;
    await connection.sql`delete from public.businesses where id in (${business}::uuid, ${foreignBusiness}::uuid)`;
    await connection.sql`delete from auth.users where id in (
      ${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid, ${foreignActor}::uuid
    )`;
    if (runtimeRoleName) await connection.sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await connection.close();
    connection = undefined;
  });

  it("defines tenant-scoped Catalog tables without Inventory quantities or barcode", async () => {
    const tables = ["products", "bundles", "bundle_components", "product_images", "catalog_price_history"];
    const rls = await database().sql`
      select relname, relrowsecurity
      from pg_class
      where relnamespace = 'public'::regnamespace and relname in ${database().sql(tables)}
      order by relname
    `;
    expect(rls).toHaveLength(5);
    expect(rls.every((row) => row.relrowsecurity)).toBe(true);

    const forbiddenColumns = await database().sql`
      select table_name, column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name in ('products', 'bundles', 'bundle_components')
        and column_name in ('barcode', 'on_hand', 'reserved', 'available', 'quantity_on_hand')
    `;
    expect(forbiddenColumns).toHaveLength(0);

    const coveredPolicies = await database().sql`
      select count(*)::int as covered
      from pg_policy policy
      join pg_class relation on relation.oid = policy.polrelid
      where relation.relname in ('products', 'bundles', 'bundle_components', 'product_images', 'catalog_price_history')
        and exists (
          select 1 from unnest(policy.polroles) policy_role
          join pg_roles role_info on role_info.oid = policy_role
          where role_info.rolname = 'inventory_app'
        )
    `;
    expect(coveredPolicies).toEqual([{ covered: 15 }]);

    const historyPrivileges = await database().sql`
      select has_table_privilege('inventory_app', 'public.catalog_price_history', 'SELECT') as can_select,
             has_table_privilege('inventory_app', 'public.catalog_price_history', 'INSERT') as can_insert,
             has_table_privilege('inventory_app', 'public.catalog_price_history', 'UPDATE') as can_update,
             has_table_privilege('inventory_app', 'public.catalog_price_history', 'DELETE') as can_delete
    `;
    expect(historyPrivileges).toEqual([{
      can_select: true,
      can_insert: false,
      can_update: false,
      can_delete: false,
    }]);

    const authenticatedMutationPrivileges = await database().sql`
      select table_name,
             has_table_privilege('authenticated', format('public.%s', table_name), 'SELECT') as can_select,
             has_table_privilege('authenticated', format('public.%s', table_name), 'INSERT') as can_insert,
             has_table_privilege('authenticated', format('public.%s', table_name), 'UPDATE') as can_update,
             has_table_privilege('authenticated', format('public.%s', table_name), 'DELETE') as can_delete
      from (values ('products'), ('bundles'), ('bundle_components')) protected_tables(table_name)
      order by table_name
    `;
    expect(authenticatedMutationPrivileges).toEqual([
      { table_name: "bundle_components", can_select: true, can_insert: false, can_update: false, can_delete: false },
      { table_name: "bundles", can_select: true, can_insert: false, can_update: false, can_delete: false },
      { table_name: "products", can_select: false, can_insert: false, can_update: false, can_delete: false },
    ]);

    const mutationPolicyRoles = await database().sql`
      select relation.relname as table_name, policy.polname,
             array_agg(role_info.rolname order by role_info.rolname) as role_names
      from pg_policy policy
      join pg_class relation on relation.oid = policy.polrelid
      cross join unnest(policy.polroles) policy_role
      join pg_roles role_info on role_info.oid = policy_role
      where relation.relname in ('products', 'bundles', 'bundle_components')
        and policy.polcmd <> 'r'
      group by relation.relname, policy.polname
      order by relation.relname, policy.polname
    `;
    expect(mutationPolicyRoles).toHaveLength(7);
    expect(mutationPolicyRoles.every((row) =>
      JSON.stringify(row.role_names) === JSON.stringify(["inventory_app"]))).toBe(true);

    const triggerFunctions = await database().sql`
      select procedure.proname, procedure.prosecdef, procedure.proconfig,
             coalesce((
               select bool_or(privilege.grantee <> procedure.proowner)
               from aclexplode(procedure.proacl) privilege
             ), false) as has_nonowner_execute
      from pg_proc procedure
      where procedure.pronamespace = 'public'::regnamespace
        and procedure.proname in (
          'normalize_and_guard_catalog_sku',
          'protect_product_image_identity',
          'validate_product_image_collection',
          'record_catalog_price_history',
          'reject_catalog_price_history_mutation',
          'reject_live_catalog_item_delete',
          'require_business_media_cleanup',
          'protect_terminal_catalog_archive'
        )
      order by procedure.proname
    `;
    expect(triggerFunctions).toHaveLength(8);
    expect(triggerFunctions.every((row) => row.prosecdef)).toBe(true);
    expect(triggerFunctions.every((row) =>
      row.proconfig?.includes("search_path=public, auth, pg_temp"))).toBe(true);
    expect(triggerFunctions.every((row) => !row.has_nonowner_execute)).toBe(true);
  });

  it("makes authenticated Catalog mutation ACL-negative for every tenant role", async () => {
    const productId = randomUUID();
    const bundleId = randomUUID();
    await asInventoryActor(ownerActor, async (client) => {
      await insertProduct(client, productId, `ACL-PRODUCT-${randomUUID()}`);
      await client.unsafe(
        `insert into public.bundles (id, business_id, sku, sku_normalized, name)
         values ($1::uuid, $2::uuid, $3, 'ignored', 'ACL Bundle')`,
        [bundleId, business, `ACL-BUNDLE-${randomUUID()}`],
      );
      await client.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 1)`,
        [business, bundleId, productId],
      );
    });

    for (const [actorId, targetBusiness] of [
      [ownerActor, business],
      [managerActor, business],
      [cashierActor, business],
      [foreignActor, foreignBusiness],
    ]) {
      await expect(asAuthenticatedActor(actorId, (client) => client.unsafe(
        `insert into public.products (business_id, sku, sku_normalized, name, category)
         values ($1::uuid, $2, 'ignored', 'Denied', 'General')`,
        [targetBusiness, `ACL-DENIED-${randomUUID()}`],
      ).then(() => undefined))).rejects.toThrow(/permission denied/i);
      await expect(asAuthenticatedActor(actorId, (client) => client.unsafe(
        "update public.bundles set name = 'Denied' where id = $1::uuid",
        [bundleId],
      ).then(() => undefined))).rejects.toThrow(/permission denied/i);
      await expect(asAuthenticatedActor(actorId, (client) => client.unsafe(
        "delete from public.bundle_components where bundle_id = $1::uuid",
        [bundleId],
      ).then(() => undefined))).rejects.toThrow(/permission denied/i);
    }

    const unchanged = await database().sql`
      select b.name, count(c.id)::int as component_count
      from public.bundles b
      join public.bundle_components c on c.bundle_id = b.id
      where b.id = ${bundleId}::uuid
      group by b.name
    `;
    expect(unchanged).toEqual([{ name: "ACL Bundle", component_count: 1 }]);
    await expect(asAuthenticatedActor(ownerActor, (client) =>
      client.unsafe("select id from public.products where id = $1::uuid", [productId]))).rejects.toThrow(/permission denied/i);
  });

  it("enforces OWNER/MANAGER mutation, CASHIER read-only, and foreign-tenant denial", async () => {
    const ownerProduct = randomUUID();
    const managerProduct = randomUUID();
    const foreignProduct = randomUUID();
    await asInventoryActor(ownerActor, (client) => insertProduct(client, ownerProduct, "OWNER-1"));
    await asInventoryActor(managerActor, (client) => insertProduct(client, managerProduct, "MANAGER-1"));
    await asInventoryActor(foreignActor, (client) => client.unsafe(
      `insert into public.products (id, business_id, sku, sku_normalized, name, category)
       values ($1::uuid, $2::uuid, 'FOREIGN-1', 'ignored', 'Foreign', 'General')`,
      [foreignProduct, foreignBusiness],
    ).then(() => undefined));

    await expect(asAuthenticatedActor(cashierActor, (client) =>
      client.unsafe("select id from public.products order by id"))).rejects.toThrow(/permission denied/i);
    await expect(
      asAuthenticatedActor(cashierActor, (client) => insertProduct(client, randomUUID(), "CASHIER-DENIED")),
    ).rejects.toThrow(/permission denied/i);

    await expect(asAuthenticatedActor(ownerActor, (client) =>
      client.unsafe("select id from public.products where id = $1::uuid", [foreignProduct]))).rejects.toThrow(/permission denied/i);
    await asInventoryActor(ownerActor, async (client) => {
      const rows = await client.unsafe(
        "update public.products set name = 'forged' where id = $1::uuid returning id",
        [foreignProduct],
      );
      expect(rows).toHaveLength(0);
    });

    // The cross-table uniqueness trigger is SECURITY DEFINER. It must reject
    // the tenant before looking up a SKU, so both an existing and a novel
    // foreign-tenant value expose only the same authorization result.
    for (const sku of ["FOREIGN-1", "FOREIGN-NOVEL"]) {
      await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
        `insert into public.bundles (business_id, sku, sku_normalized, name)
         values ($1::uuid, $2, 'ignored', 'Denied')`,
        [foreignBusiness, sku],
      ).then(() => undefined))).rejects.toThrow(/catalog mutation not authorized/i);
    }

    const directImage = productImageValues(ownerProduct, 0, true);
    await expect(asAuthenticatedActor(managerActor, (client) => client.unsafe(
      `insert into public.product_images (
        id, business_id, product_id, object_key, content_type,
        byte_length, width, height, sha256, sort_order, is_primary
      ) values ($1::uuid, $2::uuid, $3::uuid, $4, 'image/webp',
        128, 100, 100, repeat('a', 64), $5, $6)`,
      directImage.parameters,
    ).then(() => undefined))).rejects.toThrow(/permission denied/i);
    await expect(asAuthenticatedActor(cashierActor, (client) => client.unsafe(
      "update public.product_images set is_primary = false where product_id = $1::uuid",
      [ownerProduct],
    ).then(() => undefined))).rejects.toThrow(/permission denied/i);
    await expect(asAuthenticatedActor(foreignActor, (client) => client.unsafe(
      "delete from public.product_images where product_id = $1::uuid",
      [ownerProduct],
    ).then(() => undefined))).rejects.toThrow(/permission denied/i);
  });

  it("normalizes display SKUs and enforces Business-wide uniqueness across Product and Bundle", async () => {
    const productId = randomUUID();
    await asInventoryActor(ownerActor, (client) => insertProduct(client, productId, "  Merchant   SKU  "));
    const stored = await database().sql`
      select sku, sku_normalized from public.products where id = ${productId}::uuid
    `;
    expect(stored).toEqual([{ sku: "  Merchant   SKU  ", sku_normalized: "merchant sku" }]);

    await asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.products set sku_normalized = 'forged-normalization' where id = $1::uuid",
      [productId],
    ).then(() => undefined));
    const normalizationProtected = await database().sql`
      select sku_normalized from public.products where id = ${productId}::uuid
    `;
    expect(normalizationProtected).toEqual([{ sku_normalized: "merchant sku" }]);

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      `insert into public.bundles (business_id, sku, sku_normalized, name)
       values ($1::uuid, 'merchant sku', 'forged', 'Duplicate')`,
      [business],
    ).then(() => undefined))).rejects.toThrow(/catalog SKU already exists|unique/i);

    await expect(asInventoryActor(ownerActor, (client) => insertProduct(
      client, randomUUID(), "MERCHANT SKU", "Duplicate Product",
    ))).rejects.toThrow(/unique/i);

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.products set archived_at = now() where id = $1::uuid",
      [productId],
    ).then(() => undefined))).rejects.toThrow(/archive_requires_inactive/i);
    await asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.products set status = 'INACTIVE', archived_at = now() where id = $1::uuid",
      [productId],
    ).then(() => undefined));
  });

  it("serializes a concurrent Product-vs-Bundle normalized SKU collision", async () => {
    const productId = randomUUID();
    const sku = `CONCURRENT-SKU-${randomUUID()}`;
    let releaseFirst!: () => void;
    let markFirstInserted!: () => void;
    const firstInserted = new Promise<void>((resolve) => { markFirstInserted = resolve; });
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const firstWriter = asInventoryActor(ownerActor, async (client) => {
      await insertProduct(client, productId, sku);
      markFirstInserted();
      await holdFirst;
    });
    await firstInserted;

    let publishSecondPid!: (pid: number) => void;
    const secondPid = new Promise<number>((resolve) => { publishSecondPid = resolve; });
    const secondWriter = asInventoryActor(ownerActor, async (client) => {
      const rows = await client.unsafe("select pg_backend_pid()::int as pid");
      publishSecondPid(rows[0]?.pid as number);
      await client.unsafe(
        `insert into public.bundles (business_id, sku, sku_normalized, name)
         values ($1::uuid, $2, 'ignored', 'Concurrent collision')`,
        [business, sku.toLowerCase()],
      );
    });

    const waitingPid = await secondPid;
    let observedAdvisoryWait = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const waiting = await database().sql`
          select exists (
            select 1 from pg_locks
            where pid = ${waitingPid} and locktype = 'advisory' and not granted
          ) as waiting
        `;
        if (waiting[0]?.waiting) {
          observedAdvisoryWait = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      releaseFirst();
    }

    expect(observedAdvisoryWait).toBe(true);
    await firstWriter;
    await expect(secondWriter).rejects.toThrow(/catalog SKU already exists/i);
    const surviving = await database().sql`
      select
        (select count(*)::int from public.products where business_id = ${business}::uuid and sku_normalized = ${sku.toLowerCase()}) as products,
        (select count(*)::int from public.bundles where business_id = ${business}::uuid and sku_normalized = ${sku.toLowerCase()}) as bundles
    `;
    expect(surviving).toEqual([{ products: 1, bundles: 0 }]);
  });

  it("enforces exact Money pairs and preserves append-only price and cost changes", async () => {
    const productId = randomUUID();
    const bundleId = randomUUID();
    await asInventoryActor(ownerActor, async (client) => {
      await client.unsafe(
        `insert into public.products (
          id, business_id, sku, sku_normalized, name, category,
          current_cost_minor, current_cost_currency,
          current_retail_price_minor, current_retail_price_currency
        ) values ($1::uuid, $2::uuid, 'MONEY-1', 'ignored', 'Money Product', 'General',
          1000, 'PHP', 1500, 'PHP')`,
        [productId, business],
      );
      await client.unsafe(
        `update public.products
            set current_retail_price_minor = 1600,
                current_cost_minor = null,
                current_cost_currency = null
          where id = $1::uuid`,
        [productId],
      );
      await client.unsafe(
        `insert into public.bundles (
          id, business_id, sku, sku_normalized, name,
          current_retail_price_minor, current_retail_price_currency,
          current_technician_price_minor, current_technician_price_currency
        ) values ($1::uuid, $2::uuid, 'MONEY-BUNDLE-1', 'ignored', 'Money Bundle', 2500, 'PHP', 2200, 'PHP')`,
        [bundleId, business],
      );
      await client.unsafe(
        `update public.bundles
            set current_retail_price_minor = 2600,
                current_technician_price_minor = 2300
          where id = $1::uuid`,
        [bundleId],
      );
    });

    const history = await database().sql`
      select price_kind, amount_minor, currency, changed_by
      from public.catalog_price_history
      where product_id = ${productId}::uuid
      order by revision
    `;
    expect(history).toHaveLength(4);
    expect(history.map((row) => [row.price_kind, row.amount_minor, row.currency])).toEqual([
      ["PRODUCT_COST", "1000", "PHP"],
      ["PRODUCT_RETAIL_PRICE", "1500", "PHP"],
      ["PRODUCT_COST", null, null],
      ["PRODUCT_RETAIL_PRICE", "1600", "PHP"],
    ]);
    expect(history.every((row) => row.changed_by === ownerActor)).toBe(true);

    const bundleHistory = await database().sql`
      select price_kind, amount_minor, currency, changed_by
      from public.catalog_price_history
      where bundle_id = ${bundleId}::uuid
      order by revision
    `;
    expect(bundleHistory).toEqual([
      { price_kind: "BUNDLE_RETAIL_PRICE", amount_minor: "2500", currency: "PHP", changed_by: ownerActor },
      { price_kind: "BUNDLE_TECHNICIAN_PRICE", amount_minor: "2200", currency: "PHP", changed_by: ownerActor },
      { price_kind: "BUNDLE_RETAIL_PRICE", amount_minor: "2600", currency: "PHP", changed_by: ownerActor },
      { price_kind: "BUNDLE_TECHNICIAN_PRICE", amount_minor: "2300", currency: "PHP", changed_by: ownerActor },
    ]);

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      `insert into public.products (
        business_id, sku, sku_normalized, name, category,
        current_cost_minor, current_cost_currency
      ) values ($1::uuid, 'BAD-MONEY-PAIR', 'ignored', 'Bad', 'General', 1, null)`,
      [business],
    ).then(() => undefined))).rejects.toThrow(/products_cost_pair/i);

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      `insert into public.products (
        business_id, sku, sku_normalized, name, category,
        current_cost_minor, current_cost_currency,
        current_retail_price_minor, current_retail_price_currency
      ) values ($1::uuid, 'BAD-CURRENCY', 'ignored', 'Bad', 'General', 1, 'PHP', 2, 'USD')`,
      [business],
    ).then(() => undefined))).rejects.toThrow(/products_(money_same_currency|retail_operating_currency)/i);

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      `insert into public.bundles (
        business_id, sku, sku_normalized, name,
        current_retail_price_minor, current_retail_price_currency
      ) values ($1::uuid, 'BAD-BUNDLE-MONEY', 'ignored', 'Bad Bundle', -1, 'php')`,
      [business],
    ).then(() => undefined))).rejects.toThrow();

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.bundles set archived_at = now() where id = $1::uuid",
      [bundleId],
    ).then(() => undefined))).rejects.toThrow(/archive_requires_inactive/i);
    await asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.bundles set status = 'INACTIVE', archived_at = now() where id = $1::uuid",
      [bundleId],
    ).then(() => undefined));

    await expect(database().sql`
      update public.catalog_price_history set amount_minor = 999 where product_id = ${productId}::uuid
    `).rejects.toThrow(/append-only/i);
  });

  it("keeps Bundle components tenant-consistent, unique, and strictly positive", async () => {
    const productId = randomUUID();
    const bundleId = randomUUID();
    await asInventoryActor(managerActor, async (client) => {
      await insertProduct(client, productId, "COMPONENT-1");
      await client.unsafe(
        `insert into public.bundles (id, business_id, sku, sku_normalized, name)
         values ($1::uuid, $2::uuid, 'BUNDLE-1', 'ignored', 'Bundle')`,
        [bundleId, business],
      );
      await client.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 2)`,
        [business, bundleId, productId],
      );
    });

    await expect(asInventoryActor(managerActor, (client) => client.unsafe(
      `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
       values ($1::uuid, $2::uuid, $3::uuid, 1)`,
      [business, bundleId, productId],
    ).then(() => undefined))).rejects.toThrow(/bundle_components_bundle_product_key/i);
    await expect(asInventoryActor(managerActor, (client) => client.unsafe(
      `update public.bundle_components set required_quantity = 0
       where bundle_id = $1::uuid and product_id = $2::uuid`,
      [bundleId, productId],
    ).then(() => undefined))).rejects.toThrow(/required_quantity/i);
  });

  it("enforces normalized ProductImage metadata, contiguous order, and exactly one primary", async () => {
    const productId = randomUUID();
    await asInventoryActor(ownerActor, (client) => insertProduct(client, productId, "IMAGES-1"));
    await asInventoryActor(ownerActor, async (client) => {
      for (let position = 0; position < 8; position += 1) {
        await insertImage(client, productId, position, position === 0);
      }
    });
    const images = await database().sql`
      select sort_order, is_primary from public.product_images
      where product_id = ${productId}::uuid order by sort_order
    `;
    expect(images).toHaveLength(8);
    expect(images.filter((row) => row.is_primary)).toHaveLength(1);

    await expect(asAuthenticatedActor(ownerActor, (client) => client.unsafe(
      "delete from public.products where id = $1::uuid",
      [productId],
    ).then(() => undefined))).rejects.toThrow(/permission denied/i);
    await expect(database().sql`
      delete from public.products where id = ${productId}::uuid
    `).rejects.toThrow(/archived, not deleted/i);
    await expect(database().sql`
      delete from public.businesses where id = ${business}::uuid
    `).rejects.toThrow(/object cleanup before deletion/i);

    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.product_images set width = 50 where product_id = $1::uuid and sort_order = 0",
      [productId],
    ).then(() => undefined))).rejects.toThrow(/normalized object metadata are immutable/i);

    await expect(asInventoryActor(ownerActor, (client) => insertImage(client, productId, 8))).rejects.toThrow(/sort_order/i);
    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      "update public.product_images set is_primary = false where product_id = $1::uuid and is_primary",
      [productId],
    ).then(() => undefined))).rejects.toThrow(/exactly one primary/i);

    await asInventoryActor(ownerActor, async (client) => {
      await client.unsafe(
        "update public.product_images set is_primary = (sort_order = 1) where product_id = $1::uuid",
        [productId],
      );
    });
    const replaced = await database().sql`
      select sort_order from public.product_images where product_id = ${productId}::uuid and is_primary
    `;
    expect(replaced).toEqual([{ sort_order: 1 }]);
  });

  it("serializes concurrent eighth/ninth image writers with a short Product lock", async () => {
    const productId = randomUUID();
    await asInventoryActor(ownerActor, (client) => insertProduct(client, productId, "IMAGES-CONCURRENT"));
    await asInventoryActor(ownerActor, async (client) => {
      for (let position = 0; position < 7; position += 1) {
        await insertImage(client, productId, position, position === 0);
      }
    });

    let releaseFirst!: () => void;
    let markFirstLocked!: () => void;
    const firstLocked = new Promise<void>((resolve) => { markFirstLocked = resolve; });
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const firstWriter = runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe("select id from public.products where id = $1::uuid for update", [productId]);
      const count = await client.unsafe(
        "select count(*)::int as count from public.product_images where product_id = $1::uuid",
        [productId],
      );
      expect(count).toEqual([{ count: 7 }]);
      markFirstLocked();
      await holdFirst;
      await insertImage(client, productId, 7);
    });

    await firstLocked;
    const secondWriter = runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe("select id from public.products where id = $1::uuid for update", [productId]);
      const count = await client.unsafe(
        "select count(*)::int as count from public.product_images where product_id = $1::uuid",
        [productId],
      );
      if (count[0]?.count === 8) throw new Error("Product already has eight images");
      await insertImage(client, productId, 7);
    });

    releaseFirst();
    await firstWriter;
    await expect(secondWriter).rejects.toThrow("Product already has eight images");
    const finalCount = await database().sql`
      select count(*)::int as count from public.product_images where product_id = ${productId}::uuid
    `;
    expect(finalCount).toEqual([{ count: 8 }]);
  });
});
