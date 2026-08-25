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
import { DrizzleCatalogRepositoryFactory } from "../../catalog";
import { AdjustStock } from "../application/commands/adjust-stock";
import { TransactionBoundInventoryCommerceWriterFactory } from "../application/commands/fulfill-available";
import { ConsumeStock, ReleaseStock, ReserveBundleStock, ReserveStock } from "../application/commands/stock-reservations";
import { ReceiveStock, type ReceiveStockExecutionContextProvider } from "../application/commands/receive-stock";
import { DrizzleInventoryRepositoryFactory } from "./drizzle-inventory-repository";
import { InventoryQueryService } from "../application/queries/inventory-queries";

export interface InventoryRequestSelection {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
}

export interface InventoryRequestRuntime {
  readonly receiveStock: ReceiveStock;
  readonly adjustStock: AdjustStock;
  readonly reserveStock: ReserveStock;
  readonly reserveBundleStock: ReserveBundleStock;
  readonly releaseStock: ReleaseStock;
  readonly consumeStock: ConsumeStock;
  readonly commerceWriterFactory: TransactionBoundInventoryCommerceWriterFactory;
  readonly queries: InventoryQueryService;
  getExecutionContext(): Promise<ExecutionContext>;
  close(): Promise<void>;
}

/** Server-entry composition for the first authoritative Inventory command. */
export async function createInventoryRequestRuntime(
  supabase: RequestBoundSupabaseClient,
  selection: InventoryRequestSelection,
): Promise<InventoryRequestRuntime> {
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
  const contexts: ReceiveStockExecutionContextProvider = {
    getExecutionContext: async () => getExecutionContext(),
  };
  const inventoryRepositories = new DrizzleInventoryRepositoryFactory();

  return {
    receiveStock: new ReceiveStock(
      contexts,
      transactions,
      inventoryRepositories,
      new DrizzleCatalogRepositoryFactory(),
    ),
    adjustStock: new AdjustStock(
      contexts,
      transactions,
      inventoryRepositories,
      new DrizzleCatalogRepositoryFactory(),
    ),
    reserveStock: new ReserveStock(
      contexts,
      transactions,
      inventoryRepositories,
      new DrizzleCatalogRepositoryFactory(),
    ),
    reserveBundleStock: new ReserveBundleStock(
      contexts,
      transactions,
      inventoryRepositories,
      new DrizzleCatalogRepositoryFactory(),
    ),
    releaseStock: new ReleaseStock(
      contexts,
      transactions,
      inventoryRepositories,
    ),
    consumeStock: new ConsumeStock(
      contexts,
      transactions,
      inventoryRepositories,
    ),
    queries: new InventoryQueryService(
      contexts,
      transactions,
      inventoryRepositories,
    ),
    commerceWriterFactory: new TransactionBoundInventoryCommerceWriterFactory(inventoryRepositories),
    getExecutionContext,
    close: () => connection.close(),
  };
}
