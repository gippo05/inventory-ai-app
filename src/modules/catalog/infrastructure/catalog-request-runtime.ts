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

/**
 * Server-entry composition for one verified Supabase request. It keeps Next.js
 * and cookie concerns in `src/app`, while all reads and writes still flow
 * through actor-scoped application transactions over APP_DATABASE_URL.
 */
export async function createCatalogRequestRuntime(
  supabase: RequestBoundSupabaseClient,
  selection: CatalogRequestSelection,
): Promise<CatalogRequestRuntime> {
  const connection = await createVerifiedRuntimeDatabaseConnection();
  const transactions = new DrizzleTransactionManager(connection);
  const organizationRepositories = createDrizzleOrganizationRepositoryFactory();
  const resolver = createTransactionalExecutionContextResolver(
    createSupabaseAuthenticatedActorProvider(supabase),
    transactions,
    organizationRepositories,
  );

  let contextPromise: Promise<ExecutionContext> | undefined;
  const getExecutionContext = () => {
    contextPromise ??= resolver.resolve(selection);
    return contextPromise;
  };
  const contexts: CatalogExecutionContextProvider = {
    getExecutionContext: async () => getExecutionContext(),
  };
  const repositories = new DrizzleCatalogRepositoryFactory();

  return {
    commands: new CatalogCommandService(contexts, transactions, repositories),
    queries: new CatalogQueryService(contexts, transactions, repositories),
    getExecutionContext,
    close: () => connection.close(),
  };
}
