import { randomUUID } from "node:crypto";
import {
  CompletePhysicalSale, CreateWholesaleOrder, FulfillWholesaleOrder,
  DrizzleSalesRepositoryFactory,
} from "../../../src/modules/sales";
import { asBundleId, asProductId, DrizzleCatalogRepositoryFactory, TransactionBoundCatalogCommerceReaderFactory } from "../../../src/modules/catalog";
import {
  DrizzleInventoryRepositoryFactory, ReceiveStock,
  TransactionBoundInventoryCommerceWriterFactory, TransactionBoundWholesaleInventoryCommerceWriterFactory,
} from "../../../src/modules/inventory";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, LOCAL_DATABASE_URL, type DatabaseConnection } from "../../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../../src/shared/infrastructure/database/transaction-manager";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../../src/shared/primitives/identifiers";
import type { ExecutionContext } from "../../../src/shared/primitives/execution-context";
import { Money } from "../../../src/shared/primitives/money";

export const php = (minor: number | bigint | string) => Money.fromMinorUnits(BigInt(minor), "PHP");
export type TestRole = "OWNER" | "MANAGER" | "CASHIER";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function parseLoopbackDatabaseUrl(databaseUrl: string): URL {
  const parsed = new URL(databaseUrl);
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error("ReturnsFixture requires a PostgreSQL loopback URL");
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error("ReturnsFixture refuses non-loopback database hosts");
  }
  return parsed;
}

export function buildLoopbackRuntimeDatabaseUrl(adminDatabaseUrl: URL, role: string, password: string): string {
  const runtimeUrl = new URL(adminDatabaseUrl.toString());
  runtimeUrl.username = role;
  runtimeUrl.password = password;
  return runtimeUrl.toString();
}

/** Dedicated loopback PostgreSQL fixture; never reads a remote DATABASE_URL. */
export class ReturnsFixture {
  private readonly databaseUrl: URL;
  readonly admin: DatabaseConnection;
  runtime!: DatabaseConnection;
  private runtimeRole = "";
  private readonly businesses: string[] = [];
  private readonly actors: string[] = [];

  constructor(databaseUrl: string = LOCAL_DATABASE_URL) {
    this.databaseUrl = parseLoopbackDatabaseUrl(databaseUrl);
    this.admin = createDatabaseConnection(this.databaseUrl.toString(), { max: 10 });
  }

  async start() {
    this.runtimeRole = `returns_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    await this.admin.sql.unsafe(`create role ${this.runtimeRole} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`);
    await this.admin.sql.unsafe(`grant inventory_app to ${this.runtimeRole} with inherit false, set true`);
    this.runtime = await createVerifiedRuntimeDatabaseConnection(
      buildLoopbackRuntimeDatabaseUrl(this.databaseUrl, this.runtimeRole, password),
      { max: 12 },
    );
  }

  async tenant(actorOverrides: Partial<Record<TestRole, string>> = {}) {
    const businessId = asBusinessId(randomUUID());
    const locationId = asLocationId(randomUUID());
    const productA = randomUUID();
    const productB = randomUUID();
    const productC = randomUUID();
    const bundleId = randomUUID();
    const actors = {
      OWNER: asActorId(actorOverrides.OWNER ?? randomUUID()),
      MANAGER: asActorId(actorOverrides.MANAGER ?? randomUUID()),
      CASHIER: asActorId(actorOverrides.CASHIER ?? randomUUID()),
    };
    this.businesses.push(businessId);
    for (const role of ["OWNER", "MANAGER", "CASHIER"] as const) {
      const actor = actors[role];
      this.actors.push(actor);
      if (!actorOverrides[role]) {
        await this.admin.sql`insert into auth.users (id,aud,role,email,email_confirmed_at,created_at,updated_at,raw_app_meta_data,raw_user_meta_data)
          values (${actor}::uuid,'authenticated','authenticated',${`returns-${actor}@example.test`},now(),now(),now(),'{}'::jsonb,'{}'::jsonb)`;
      }
    }
    await this.admin.sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claim.sub', ${actors.OWNER}, true)`;
      await tx`insert into public.businesses(id,name,created_by) values (${businessId}::uuid,'Returns Test',${actors.OWNER}::uuid)`;
      for (const role of ["OWNER", "MANAGER", "CASHIER"] as const) {
        await tx`insert into public.business_memberships(business_id,user_id,role,is_active)
          values (${businessId}::uuid,${actors[role]}::uuid,${role}::public.business_membership_role,true)`;
      }
      await tx`insert into public.locations(id,business_id,name,is_active) values (${locationId}::uuid,${businessId}::uuid,'Return Counter',true)`;
      for (const [id, sku] of [[productA, "RETURN-A"], [productB, "RETURN-B"], [productC, "RETURN-C"]]) {
        await tx`insert into public.products(id,business_id,sku,sku_normalized,name,category,status,current_cost_minor,current_cost_currency,current_retail_price_minor,current_retail_price_currency,current_technician_price_minor,current_technician_price_currency)
          values (${id}::uuid,${businessId}::uuid,${sku},${sku!.toLowerCase()},${sku},'Test','ACTIVE',200,'PHP',1000,'PHP',800,'PHP')`;
      }
      await tx`insert into public.bundles(id,business_id,sku,sku_normalized,name,status,current_retail_price_minor,current_retail_price_currency,current_technician_price_minor,current_technician_price_currency)
        values (${bundleId}::uuid,${businessId}::uuid,'RETURN-KIT','return-kit','Historical Kit','ACTIVE',3000,'PHP',2400,'PHP')`;
      await tx`insert into public.bundle_components(business_id,bundle_id,product_id,required_quantity)
        values (${businessId}::uuid,${bundleId}::uuid,${productA}::uuid,1),(${businessId}::uuid,${bundleId}::uuid,${productB}::uuid,2)`;
    });
    const memberships = await this.admin.sql`select id::text,user_id::text from public.business_memberships where business_id=${businessId}::uuid`;
    const context = (role: TestRole = "MANAGER"): ExecutionContext => ({
      actorId: actors[role], businessId, locationId,
      membershipId: asMembershipId(String(memberships.find((r) => r.user_id === actors[role])!.id)), role,
    });
    const transactions = new DrizzleTransactionManager(this.runtime);
    const catalog = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
    const inventory = new DrizzleInventoryRepositoryFactory();
    const sales = new DrizzleSalesRepositoryFactory();
    const wholesaleInventory = new TransactionBoundWholesaleInventoryCommerceWriterFactory(inventory);
    const contexts = { getExecutionContext: () => Promise.resolve(context()) };
    const receive = new ReceiveStock(contexts, transactions, inventory, new DrizzleCatalogRepositoryFactory());
    for (const productId of [productA, productB]) {
      await receive.execute({ businessId, locationId, productId: asProductId(productId), quantity: BigInt(100), idempotencyKey: randomUUID() });
    }
    const physical = new CompletePhysicalSale(contexts, transactions, sales, catalog, new TransactionBoundInventoryCommerceWriterFactory(inventory));
    const createWholesale = new CreateWholesaleOrder(contexts, transactions, sales, catalog, wholesaleInventory);
    const fulfillWholesale = new FulfillWholesaleOrder(contexts, transactions, sales, wholesaleInventory);
    const sold = async (quantity = BigInt(1), bundle = false, paidMinor?: bigint, fulfilled = true) => {
      const unit = bundle ? BigInt(3000) : BigInt(1000);
      const line = { targetType: bundle ? "BUNDLE" as const : "PRODUCT" as const, targetId: bundle ? asBundleId(bundleId) : asProductId(productA), quantity };
      let orderId: string;
      if (paidMinor === undefined) {
        const result = await physical.execute({ idempotencyKey: randomUUID(), lines: [{ ...line, selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(unit) }], payments: [{ method: "CASH", amount: php(unit * quantity) }] });
        orderId = result.orderId;
      } else {
        const result = await createWholesale.execute({ idempotencyKey: randomUUID(), paymentTerms: "COD", lines: [{ ...line, negotiatedBaseUnitPrice: php(unit) }], payments: paidMinor > BigInt(0) ? [{ method: "CASH", amount: php(paidMinor) }] : [] });
        orderId = result.orderId;
        if (fulfilled) await fulfillWholesale.execute({ orderId: result.orderId, idempotencyKey: randomUUID() });
      }
      const items = await this.admin.sql`select id::text,bundle_components_snapshot from public.order_items where order_id=${orderId}::uuid order by id`;
      return { orderId, orderItemId: String(items[0]!.id), snapshot: items[0]!.bundle_components_snapshot };
    };
    const stock = async (productId = productA) => {
      const rows = await this.admin.sql`select on_hand_quantity::text as on_hand,reserved_quantity::text as reserved,(on_hand_quantity-reserved_quantity)::text as available
        from public.inventory_positions where business_id=${businessId}::uuid and location_id=${locationId}::uuid and product_id=${productId}::uuid`;
      return rows[0]!;
    };
    const counts = async () => {
      const result: Record<string, number> = {};
      for (const table of ["returns", "return_items", "refund_requests", "refunds", "stock_movements", "outbox_events", "idempotency_records"]) {
        const rows = await this.admin.sql.unsafe(`select count(*)::int as n from public.${table} where business_id=$1::uuid`, [businessId]);
        result[table] = Number(rows[0]!.n);
      }
      return result;
    };
    return { businessId, locationId, productA, productB, productC, bundleId, actors, context, transactions, sold, stock, counts };
  }

  async close() {
    await this.runtime?.close();
    for (const business of this.businesses.toReversed()) {
      await this.admin.sql.begin(async (tx) => {
        await tx.unsafe("alter table public.returns disable trigger returns_guard");
        await tx.unsafe("alter table public.return_items disable trigger return_items_guard");
        await tx.unsafe("alter table public.refund_requests disable trigger refund_requests_guard");
        await tx.unsafe("alter table public.refunds disable trigger refunds_guard");
        await tx`delete from public.stock_reservations where business_id=${business}::uuid`;
        await tx`delete from public.outbox_events where business_id=${business}::uuid`;
        await tx`delete from public.stock_movements where business_id=${business}::uuid`;
        await tx`delete from public.refunds where business_id=${business}::uuid`;
        await tx`delete from public.refund_requests where business_id=${business}::uuid`;
        await tx`delete from public.return_items where business_id=${business}::uuid`;
        await tx`delete from public.returns where business_id=${business}::uuid`;
        await tx`delete from public.idempotency_records where business_id=${business}::uuid`;
        await tx`delete from public.inventory_positions where business_id=${business}::uuid`;
        await tx.unsafe("alter table public.refunds enable trigger refunds_guard");
        await tx.unsafe("alter table public.refund_requests enable trigger refund_requests_guard");
        await tx.unsafe("alter table public.return_items enable trigger return_items_guard");
        await tx.unsafe("alter table public.returns enable trigger returns_guard");
        await tx`delete from public.businesses where id=${business}::uuid`;
      });
    }
    if (this.runtimeRole) await this.admin.sql.unsafe(`drop role if exists ${this.runtimeRole}`);
    for (const actor of this.actors) await this.admin.sql`delete from auth.users where id=${actor}::uuid`;
    await this.admin.close();
  }
}

export type ReturnTenant = Awaited<ReturnType<ReturnsFixture["tenant"]>>;
