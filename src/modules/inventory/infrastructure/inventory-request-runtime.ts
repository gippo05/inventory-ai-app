import {
  createVerifiedRequestSession,
  type BorrowedRequestSession,
  type RequestBoundSupabaseClient,
} from "../../organization";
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

function inventoryServices(session: BorrowedRequestSession): Omit<InventoryRequestRuntime, "getExecutionContext" | "close"> {
  const contexts: ReceiveStockExecutionContextProvider = {
    getExecutionContext: session.getExecutionContext,
  };
  const inventoryRepositories = new DrizzleInventoryRepositoryFactory();
  const catalogRepositories = new DrizzleCatalogRepositoryFactory();
  return {
    receiveStock: new ReceiveStock(contexts, session.transactions, inventoryRepositories, catalogRepositories),
    adjustStock: new AdjustStock(contexts, session.transactions, inventoryRepositories, catalogRepositories),
    reserveStock: new ReserveStock(contexts, session.transactions, inventoryRepositories, catalogRepositories),
    reserveBundleStock: new ReserveBundleStock(contexts, session.transactions, inventoryRepositories, catalogRepositories),
    releaseStock: new ReleaseStock(contexts, session.transactions, inventoryRepositories),
    consumeStock: new ConsumeStock(contexts, session.transactions, inventoryRepositories),
    queries: new InventoryQueryService(contexts, session.transactions, inventoryRepositories),
    commerceWriterFactory: new TransactionBoundInventoryCommerceWriterFactory(inventoryRepositories),
  };
}

export function createInventoryRequestRuntimeFromSession(session: BorrowedRequestSession): InventoryRequestRuntime {
  return {
    ...inventoryServices(session),
    getExecutionContext: session.getExecutionContext,
    close: () => Promise.resolve(),
  };
}

export async function createInventoryRequestRuntime(
  supabase: RequestBoundSupabaseClient,
  selection: InventoryRequestSelection,
): Promise<InventoryRequestRuntime> {
  const session = await createVerifiedRequestSession(supabase, selection);
  const runtime = createInventoryRequestRuntimeFromSession(session);
  return { ...runtime, close: () => session.close() };
}
