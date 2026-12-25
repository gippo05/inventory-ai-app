import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CatalogCommandService,
  CatalogQueryService,
  DrizzleCatalogRepositoryFactory,
  TransactionBoundCatalogCommerceReaderFactory,
  type CatalogExecutionContextProvider,
  type CatalogPriceHistoryEntry,
} from "../../src/modules/catalog";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import {
  asActorId,
  asBusinessId,
  asLocationId,
  asMembershipId,
} from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";
import type { TransactionSql } from "postgres";

function contextProvider(context: ExecutionContext): CatalogExecutionContextProvider {
  return { getExecutionContext: () => Promise.resolve(context) };
}

function revisionsAscending(a: bigint, b: bigint): number {
  return a < b ? -1 : 1;
}

function minorUnitsOrNull(entry: CatalogPriceHistoryEntry): bigint | null {
  return entry.money?.minorUnits ?? null;
}

describe("Catalog command/query repository integration", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";
  const ownerActor = asActorId(randomUUID());
  const managerActor = asActorId(randomUUID());
  const cashierActor = asActorId(randomUUID());
  const inactiveActor = asActorId(randomUUID());
  const foreignActor = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const foreignBusinessId = asBusinessId(randomUUID());

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Admin database is not initialized");
    return admin;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtime) throw new Error("Runtime database is not initialized");
    return runtime;
  }

  function executionContext(
    actorId: typeof ownerActor,
    role: ExecutionContext["role"],
    selectedBusinessId = businessId,
  ): ExecutionContext {
    return {
      actorId,
      businessId: selectedBusinessId,
      locationId: asLocationId(randomUUID()),
      membershipId: asMembershipId(randomUUID()),
      role,
    };
  }

  function services(context: ExecutionContext) {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    const repositories = new DrizzleCatalogRepositoryFactory();
    return {
      commands: new CatalogCommandService(contextProvider(context), transactions, repositories),
      queries: new CatalogQueryService(contextProvider(context), transactions, repositories),
    };
  }

  async function asRuntimeActor<T>(
    actorId: typeof ownerActor,
    work: (client: TransactionSql) => Promise<T>,
  ): Promise<T> {
    return await runtimeDatabase().sql.begin<Promise<T>>(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    });
  }

  async function asAuthenticatedActor<T>(
    actorId: typeof ownerActor,
    work: (client: TransactionSql) => Promise<T>,
  ): Promise<T> {
    return await database().sql.begin<Promise<T>>(async (client) => {
      await client.unsafe("set local role authenticated");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    });
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 2 });
    try {
      const schemaRow = await admin.sql`
        select to_regclass('public.products') as products,
               to_regclass('public.bundles') as bundles,
               to_regclass('public.catalog_price_history') as history
      `;
      if (Object.values(schemaRow[0] ?? {}).some((value) => !value)) {
        throw new Error("Sprint 1 Catalog migration is not applied");
      }
      for (const [actor, label] of [
        [ownerActor, "owner"],
        [managerActor, "manager"],
        [cashierActor, "cashier"],
        [inactiveActor, "inactive"],
        [foreignActor, "foreign"],
      ]) {
        await admin.sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${actor}::uuid, 'authenticated', 'authenticated',
            ${`catalog-ops-${label}-${actor}@example.test`}, now(), now(), now(),
            '{}'::jsonb, '{}'::jsonb
          )
        `;
      }
      await admin.sql`
        insert into public.businesses (id, name, created_by)
        values
          (${businessId}::uuid, 'Catalog Commands', ${ownerActor}::uuid),
          (${foreignBusinessId}::uuid, 'Foreign Catalog Commands', ${foreignActor}::uuid)
      `;
      for (const [owner, ownerBusiness] of [
        [ownerActor, businessId],
        [foreignActor, foreignBusinessId],
      ]) {
        await admin.sql.begin(async (client) => {
          await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [owner]);
          await client.unsafe(
            `insert into public.business_memberships (business_id, user_id, role, is_active)
             values ($1::uuid, $2::uuid, 'OWNER', true)`,
            [ownerBusiness, owner],
          );
        });
      }
      await admin.sql`
        insert into public.business_memberships (business_id, user_id, role, is_active)
        values
          (${businessId}::uuid, ${managerActor}::uuid, 'MANAGER', true),
          (${businessId}::uuid, ${cashierActor}::uuid, 'CASHIER', true),
          (${businessId}::uuid, ${inactiveActor}::uuid, 'CASHIER', false)
      `;

      runtimeRoleName = `catalog_runtime_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await admin.sql.unsafe(
        `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
      );
      await admin.sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
        { max: 2 },
      );
    } catch (error) {
      await runtime?.close();
      runtime = undefined;
      if (admin) {
        await admin.sql`delete from public.businesses where id in (${businessId}::uuid, ${foreignBusinessId}::uuid)`;
        await admin.sql`delete from auth.users where id in (
          ${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid,
          ${inactiveActor}::uuid, ${foreignActor}::uuid
        )`;
        if (runtimeRoleName) await admin.sql.unsafe(`drop role ${runtimeRoleName}`);
        await admin.close();
        admin = undefined;
      }
      throw error;
    }
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await admin.sql`delete from public.product_images where business_id in (${businessId}::uuid, ${foreignBusinessId}::uuid)`;
    await admin.sql`delete from public.businesses where id in (${businessId}::uuid, ${foreignBusinessId}::uuid)`;
    await admin.sql`delete from auth.users where id in (
      ${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid,
      ${inactiveActor}::uuid, ${foreignActor}::uuid
    )`;
    if (runtimeRoleName) await admin.sql.unsafe(`drop role ${runtimeRoleName}`);
    await admin.close();
    admin = undefined;
  });

  it("creates, updates, queries, and archives Product with ordered price history", async () => {
    const owner = services(executionContext(ownerActor, "OWNER"));
    const created = await owner.commands.createProduct({
      businessId,
      sku: " OPS   PRODUCT ",
      name: "Operations Product",
      category: "General",
      currentCost: Money.fromMinorUnits(BigInt(100), "PHP"),
      currentRetailPrice: Money.fromMinorUnits(BigInt(200), "PHP"),
      currentTechnicianPrice: null,
    });
    expect(created.sku).toBe(" OPS   PRODUCT ");
    expect(created.currentRetailPrice?.minorUnits).toBe(BigInt(200));

    const commerceReader = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
    const commerceFacts = await new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(ownerActor, (transaction) =>
      commerceReader.forTransaction(transaction).resolveProduct(businessId, created.id));
    expect(commerceFacts).toMatchObject({
      targetType: "PRODUCT",
      currentRetailPrice: Money.fromMinorUnits(BigInt(200), "PHP"),
      currentTechnicianPrice: null,
      currentCost: Money.fromMinorUnits(BigInt(100), "PHP"),
    });
    await expect(new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(ownerActor, (transaction) =>
      commerceReader.forTransaction(transaction).resolvePrice({
        businessId,
        target: { kind: "PRODUCT", id: created.id },
        tier: "TECHNICIAN",
        expectedDisplayedPrice: null,
      }))).resolves.toMatchObject({ configured: false, matchesExpected: true });

    const imageIds = [randomUUID(), randomUUID()];
    await asRuntimeActor(ownerActor, async (client) => {
      for (const position of [1, 0]) {
        const imageId = imageIds[position];
        await client.unsafe(
          `insert into public.product_images (
            id, business_id, product_id, object_key, content_type,
            byte_length, width, height, sha256, sort_order, is_primary
          ) values ($1::uuid, $2::uuid, $3::uuid, $4, 'image/webp',
            128, 100, 100, repeat('b', 64), $5, $6)`,
          [
            imageId,
            businessId,
            created.id,
            `business/${businessId}/catalog/products/${created.id}/images/${imageId}.webp`,
            position,
            position === 0,
          ],
        );
      }
    });
    const withImages = await owner.queries.getProduct(businessId, created.id);
    expect(withImages?.images.map((image) => image.sortOrder)).toEqual([0, 1]);
    expect(withImages?.images.map((image) => image.id)).toEqual([
      imageIds[0], imageIds[1],
    ]);

    const updated = await owner.commands.updateProduct({
      businessId,
      productId: created.id,
      name: "Updated Product",
      currentRetailPrice: Money.fromMinorUnits(BigInt(250), "PHP"),
      currentTechnicianPrice: Money.fromMinorUnits(BigInt(225), "PHP"),
    });
    expect(updated.name).toBe("Updated Product");
    const history = await owner.queries.priceHistory(businessId, { kind: "PRODUCT", id: created.id });
    expect(history.map((entry) => [entry.priceKind, entry.money?.minorUnits])).toEqual([
      ["PRODUCT_COST", BigInt(100)],
      ["PRODUCT_RETAIL_PRICE", BigInt(200)],
      ["PRODUCT_RETAIL_PRICE", BigInt(250)],
      ["PRODUCT_TECHNICIAN_PRICE", BigInt(225)],
    ]);
    expect(history.map((entry) => entry.revision)).toEqual(history.map((entry) => entry.revision).toSorted((a, b) => revisionsAscending(a, b)));

    const archived = await owner.commands.archiveProduct(businessId, created.id);
    expect(archived).toMatchObject({ status: "INACTIVE" });
    expect(archived.archivedAt).toBeInstanceOf(Date);
    await expect(owner.commands.updateProduct({ businessId, productId: created.id, name: "Cannot revive" }))
      .rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(asAuthenticatedActor(ownerActor, (client) => client.unsafe(
      "update public.products set status = 'ACTIVE', archived_at = null where id = $1::uuid",
      [created.id],
    ))).rejects.toThrow(/permission denied/iu);
    await expect(asRuntimeActor(ownerActor, (client) => client.unsafe(
      "update public.products set status = 'ACTIVE', archived_at = null where id = $1::uuid",
      [created.id],
    ))).rejects.toThrow(/Archived Catalog item is immutable/iu);
    const unchangedArchive = await database().sql`
      select status, archived_at, name from public.products where id = ${created.id}::uuid
    `;
    expect(unchangedArchive[0]).toMatchObject({ status: "INACTIVE", name: "Updated Product" });
    expect(unchangedArchive[0]?.archived_at).toBeTruthy();
  });

  it("allows Manager bundle mutation and rolls back failed component replacement", async () => {
    const manager = services(executionContext(managerActor, "MANAGER"));
    const foreign = services(executionContext(foreignActor, "OWNER", foreignBusinessId));
    const first = await manager.commands.createProduct({ businessId, sku: "COMP-A", name: "A", category: "General" });
    const second = await manager.commands.createProduct({ businessId, sku: "COMP-B", name: "B", category: "General" });
    const created = await manager.commands.createBundle({
      businessId,
      sku: "BUNDLE-OPS",
      name: "Operations Bundle",
      currentRetailPrice: Money.fromMinorUnits(BigInt(500), "PHP"),
      currentTechnicianPrice: null,
      components: [{ productId: first.id, requiredQuantity: BigInt(2) }],
    });
    expect(created.components).toEqual([{ productId: first.id, requiredQuantity: BigInt(2) }]);
    const foreignProduct = await foreign.commands.createProduct({
      businessId: foreignBusinessId,
      sku: `FOREIGN-COMPONENT-${randomUUID()}`,
      name: "Foreign Component",
      category: "General",
    });

    await manager.commands.replaceBundleComponents(businessId, created.id, [
      { productId: first.id, requiredQuantity: BigInt(1) },
      { productId: second.id, requiredQuantity: BigInt(3) },
    ]);
    const replaced = await manager.queries.getBundle(businessId, created.id);
    expect(replaced?.components).toHaveLength(2);

    await expect(manager.commands.replaceBundleComponents(businessId, created.id, [
      { productId: first.id, requiredQuantity: BigInt(7) },
      { productId: foreignProduct.id, requiredQuantity: BigInt(1) },
    ])).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
    const afterRollback = await manager.queries.getBundle(businessId, created.id);
    expect(afterRollback?.components).toEqual(replaced?.components);

    await manager.commands.updateBundle({
      businessId,
      bundleId: created.id,
      currentRetailPrice: null,
      currentTechnicianPrice: Money.fromMinorUnits(BigInt(450), "PHP"),
    });
    const bundleHistory = await manager.queries.priceHistory(businessId, { kind: "BUNDLE", id: created.id });
    expect(bundleHistory.map((entry) => minorUnitsOrNull(entry))).toEqual([BigInt(500), null, BigInt(450)]);
    expect(bundleHistory.map((entry) => entry.revision)).toEqual(
      bundleHistory.map((entry) => entry.revision).toSorted((a, b) => revisionsAscending(a, b)),
    );

    const archived = await manager.commands.archiveBundle(businessId, created.id);
    expect(archived.status).toBe("INACTIVE");
    expect(archived.archivedAt).toBeInstanceOf(Date);
    await expect(manager.commands.updateBundle({ businessId, bundleId: created.id, name: "Cannot mutate" }))
      .rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(asRuntimeActor(managerActor, (client) => client.unsafe(
      "update public.bundles set name = 'Direct mutation' where id = $1::uuid",
      [created.id],
    ))).rejects.toThrow(/Archived Catalog item is immutable/iu);
    const unchangedBundle = await database().sql`
      select status, archived_at, name from public.bundles where id = ${created.id}::uuid
    `;
    expect(unchangedBundle[0]).toMatchObject({ status: "INACTIVE", name: "Operations Bundle" });
    expect(unchangedBundle[0]?.archived_at).toBeTruthy();
  });

  it("holds a Cashier-compatible Product Commerce snapshot lock until the outer transaction ends", async () => {
    const owner = services(executionContext(ownerActor, "OWNER"));
    const manager = services(executionContext(managerActor, "MANAGER"));
    const created = await owner.commands.createProduct({
      businessId,
      sku: `COMMERCE-LOCK-${randomUUID()}`,
      name: "Commerce Lock Product",
      category: "General",
      currentCost: Money.fromMinorUnits(BigInt(100), "PHP"),
      currentRetailPrice: Money.fromMinorUnits(BigInt(200), "PHP"),
      currentTechnicianPrice: Money.fromMinorUnits(BigInt(180), "PHP"),
    });
    const reader = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
    let releaseSnapshot!: () => void;
    const snapshotReleased = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    let snapshotLocked!: () => void;
    const snapshotAcquired = new Promise<void>((resolve) => { snapshotLocked = resolve; });

    const snapshotTransaction = new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(
      cashierActor,
      async (transaction) => {
        const facts = await reader.forTransaction(transaction).resolveProduct(businessId, created.id);
        expect(facts).toMatchObject({
          currentRetailPrice: Money.fromMinorUnits(BigInt(200), "PHP"),
          currentTechnicianPrice: Money.fromMinorUnits(BigInt(180), "PHP"),
          currentCost: Money.fromMinorUnits(BigInt(100), "PHP"),
        });
        snapshotLocked();
        await snapshotReleased;
      },
    );

    await snapshotAcquired;
    const mutation = manager.commands.updateProduct({
      businessId,
      productId: created.id,
      currentRetailPrice: Money.fromMinorUnits(BigInt(225), "PHP"),
    });
    const completedBeforeRelease = await Promise.race([
      mutation.then(() => true, () => true),
      new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, 150); }),
    ]);
    expect(completedBeforeRelease).toBe(false);

    releaseSnapshot();
    await snapshotTransaction;
    await expect(mutation).resolves.toMatchObject({
      currentRetailPrice: Money.fromMinorUnits(BigInt(225), "PHP"),
    });

    await expect(new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(cashierActor, (transaction) =>
      reader.forTransaction(transaction).resolveProduct(businessId, created.id))).resolves.toMatchObject({
      currentRetailPrice: Money.fromMinorUnits(BigInt(225), "PHP"),
    });
  });

  it("holds a Bundle Commerce snapshot lock while Bundle composition mutation is pending", async () => {
    const owner = services(executionContext(ownerActor, "OWNER"));
    const manager = services(executionContext(managerActor, "MANAGER"));
    const firstProduct = await owner.commands.createProduct({
      businessId,
      sku: `BUNDLE-LOCK-A-${randomUUID()}`,
      name: "Bundle Lock A",
      category: "General",
    });
    const secondProduct = await owner.commands.createProduct({
      businessId,
      sku: `BUNDLE-LOCK-B-${randomUUID()}`,
      name: "Bundle Lock B",
      category: "General",
    });
    const bundle = await owner.commands.createBundle({
      businessId,
      sku: `BUNDLE-LOCK-${randomUUID()}`,
      name: "Bundle Lock",
      currentRetailPrice: Money.fromMinorUnits(BigInt(500), "PHP"),
      currentTechnicianPrice: null,
      components: [{ productId: firstProduct.id, requiredQuantity: BigInt(1) }],
    });
    const reader = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
    let releaseSnapshot!: () => void;
    const snapshotReleased = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    let snapshotLocked!: () => void;
    const snapshotAcquired = new Promise<void>((resolve) => { snapshotLocked = resolve; });

    const snapshotTransaction = new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(
      cashierActor,
      async (transaction) => {
        const facts = await reader.forTransaction(transaction).resolveBundle(businessId, bundle.id);
        expect(facts?.components).toEqual([{ productId: firstProduct.id, requiredQuantity: BigInt(1) }]);
        snapshotLocked();
        await snapshotReleased;
      },
    );

    await snapshotAcquired;
    const replacement = manager.commands.replaceBundleComponents(
      businessId,
      bundle.id,
      [{ productId: secondProduct.id, requiredQuantity: BigInt(2) }],
    );
    const completedBeforeRelease = await Promise.race([
      replacement.then(() => true, () => true),
      new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, 150); }),
    ]);
    expect(completedBeforeRelease).toBe(false);

    releaseSnapshot();
    await snapshotTransaction;
    await expect(replacement).resolves.toMatchObject({
      components: [{ productId: secondProduct.id, requiredQuantity: BigInt(2) }],
    });
    await expect(new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(cashierActor, (transaction) =>
      reader.forTransaction(transaction).resolveBundle(businessId, bundle.id))).resolves.toMatchObject({
      components: [{ productId: secondProduct.id, requiredQuantity: BigInt(2) }],
    });
  });

  it("allows CASHIER reads but rejects CASHIER writes before persistence", async () => {
    const cashier = services(executionContext(cashierActor, "CASHIER"));
    const projectedProducts = await cashier.queries.listProducts(businessId);
    expect(projectedProducts).toEqual(expect.any(Array));
    expect(projectedProducts.every((product) => product.currentCost === null)).toBe(true);
    await expect(cashier.commands.createProduct({ businessId, sku: "DENIED", name: "Denied", category: "General" }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    const denied = await database().sql`
      select count(*)::int as count from public.products
      where business_id = ${businessId}::uuid and sku_normalized = 'denied'
    `;
    expect(denied).toEqual([{ count: 0 }]);
  });

  it("keeps RLS authoritative for stale inactive and forged foreign contexts", async () => {
    const inactive = services(executionContext(inactiveActor, "OWNER"));
    await expect(inactive.commands.createProduct({ businessId, sku: "INACTIVE", name: "Inactive", category: "General" }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(inactive.queries.listProducts(businessId)).resolves.toEqual([]);

    const forgedForeign = services(executionContext(foreignActor, "OWNER"));
    await expect(forgedForeign.commands.createProduct({ businessId, sku: "FOREIGN", name: "Foreign", category: "General" }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(forgedForeign.queries.listBundles(businessId)).resolves.toEqual([]);
  });

  it("rejects a command Business that differs from the trusted ExecutionContext", async () => {
    const owner = services(executionContext(ownerActor, "OWNER"));
    await expect(owner.commands.createProduct({
      businessId: foreignBusinessId,
      sku: "FORGED-BUSINESS",
      name: "Forged",
      category: "General",
    })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(owner.queries.listProducts(foreignBusinessId)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
  });
});
