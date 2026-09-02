import {
  createDrizzleOrganizationRepositoryFactory,
  createSupabaseAuthenticatedActorProvider,
  createTransactionalExecutionContextResolver,
  type RequestBoundSupabaseClient,
} from "../../organization";
import { createVerifiedRuntimeDatabaseConnection } from "../../../shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../../shared/infrastructure/database/transaction-manager";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import {
  TransactionBoundCatalogCommerceReaderFactory,
  DrizzleCatalogRepositoryFactory,
} from "../../catalog";
import {
  DrizzleInventoryRepositoryFactory,
  TransactionBoundInventoryCommerceWriterFactory,
  TransactionBoundWholesaleInventoryCommerceWriterFactory,
} from "../../inventory";
import { CompletePhysicalSale } from "../application/commands/complete-physical-sale";
import { CreateWholesaleOrder } from "../application/commands/create-wholesale-order";
import {
  CancelWholesaleOrder,
  FulfillWholesaleOrder,
} from "../application/commands/wholesale-order-lifecycle";
import { DrizzleSalesRepositoryFactory } from "./drizzle-sales-repository";

export interface SalesRequestSelection {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
}

export interface SalesRequestRuntime {
  readonly completePhysicalSale: CompletePhysicalSale;
  readonly createWholesaleOrder: CreateWholesaleOrder;
  readonly fulfillWholesaleOrder: FulfillWholesaleOrder;
  readonly cancelWholesaleOrder: CancelWholesaleOrder;
  getExecutionContext(): Promise<ExecutionContext>;
  close(): Promise<void>;
}

export async function createSalesRequestRuntime(
  supabase: RequestBoundSupabaseClient,
  selection: SalesRequestSelection,
): Promise<SalesRequestRuntime> {
  const connection = await createVerifiedRuntimeDatabaseConnection();
  const transactions = new DrizzleTransactionManager(connection);
  const resolver = createTransactionalExecutionContextResolver(
    createSupabaseAuthenticatedActorProvider(supabase),
    transactions,
    createDrizzleOrganizationRepositoryFactory(),
  );
  let contextPromise: Promise<ExecutionContext> | undefined;
  const getExecutionContext = () => {
    contextPromise ??= resolver.resolve(selection);
    return contextPromise;
  };
  const catalogReaderFactory = new TransactionBoundCatalogCommerceReaderFactory(
    new DrizzleCatalogRepositoryFactory(),
  );
  const inventoryWriterFactory = new TransactionBoundInventoryCommerceWriterFactory(
    new DrizzleInventoryRepositoryFactory(),
  );
  const wholesaleInventoryWriterFactory = new TransactionBoundWholesaleInventoryCommerceWriterFactory(
    new DrizzleInventoryRepositoryFactory(),
  );

  return {
    completePhysicalSale: new CompletePhysicalSale(
      { getExecutionContext },
      transactions,
      new DrizzleSalesRepositoryFactory(),
      catalogReaderFactory,
      inventoryWriterFactory,
    ),
    createWholesaleOrder: new CreateWholesaleOrder(
      { getExecutionContext },
      transactions,
      new DrizzleSalesRepositoryFactory(),
      catalogReaderFactory,
      wholesaleInventoryWriterFactory,
    ),
    fulfillWholesaleOrder: new FulfillWholesaleOrder(
      { getExecutionContext },
      transactions,
      new DrizzleSalesRepositoryFactory(),
      wholesaleInventoryWriterFactory,
    ),
    cancelWholesaleOrder: new CancelWholesaleOrder(
      { getExecutionContext },
      transactions,
      new DrizzleSalesRepositoryFactory(),
      wholesaleInventoryWriterFactory,
    ),
    getExecutionContext,
    close: () => connection.close(),
  };
}
