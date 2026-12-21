import {
  createVerifiedRequestSession,
  type BorrowedRequestSession,
  type RequestBoundSupabaseClient,
} from "../../organization";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import { CatalogCommandService, CatalogQueryService, type CatalogExecutionContextProvider } from "../application/catalog-operations";
import { DrizzleCatalogRepositoryFactory } from "./drizzle-catalog-repository";

export interface CatalogRequestSelection {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
}

export interface CatalogRequestRuntime {
  readonly commands: CatalogCommandService;
  readonly queries: CatalogQueryService;
  getExecutionContext(): Promise<ExecutionContext>;
  close(): Promise<void>;
}

export function createCatalogRequestRuntimeFromSession(session: BorrowedRequestSession): CatalogRequestRuntime {
  const contexts: CatalogExecutionContextProvider = {
    getExecutionContext: session.getExecutionContext,
  };
  const repositories = new DrizzleCatalogRepositoryFactory();
  return {
    commands: new CatalogCommandService(contexts, session.transactions, repositories),
    queries: new CatalogQueryService(contexts, session.transactions, repositories),
    getExecutionContext: session.getExecutionContext,
    close: () => Promise.resolve(),
  };
}

export async function createCatalogRequestRuntime(
  supabase: RequestBoundSupabaseClient,
  selection: CatalogRequestSelection,
): Promise<CatalogRequestRuntime> {
  const session = await createVerifiedRequestSession(supabase, selection);
  const runtime = createCatalogRequestRuntimeFromSession(session);
  return { ...runtime, close: () => session.close() };
}
