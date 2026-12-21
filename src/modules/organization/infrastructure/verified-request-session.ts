import {
  createDrizzleOrganizationRepositoryFactory,
} from "./drizzle-organization-repository";
import {
  createSupabaseAuthenticatedActorProvider,
  type RequestBoundSupabaseClient,
} from "./supabase-authenticated-actor-provider";
import { createTransactionalExecutionContextResolver } from "../application/execution-context";
import { createVerifiedRuntimeDatabaseConnection } from "../../../shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../../shared/infrastructure/database/transaction-manager";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { ActorId, BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../../shared/primitives/transaction";

const CLOSED_SESSION_ERROR = "VerifiedRequestSession is closed";

export interface VerifiedRequestSelection {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
}

export interface BorrowedRequestSession {
  readonly selection: VerifiedRequestSelection;
  readonly transactions: TransactionManager;
  getExecutionContext(): Promise<ExecutionContext>;
}

export interface VerifiedRequestSession extends BorrowedRequestSession {
  close(): Promise<void>;
}

export interface VerifiedRequestSessionResources {
  readonly transactions: TransactionManager;
  resolveContext(selection: VerifiedRequestSelection): Promise<ExecutionContext>;
  close(): Promise<void>;
}

export type VerifiedRequestSessionFactory = (
  supabase: RequestBoundSupabaseClient,
  selection: VerifiedRequestSelection,
) => Promise<VerifiedRequestSession>;

function closedSessionError(): Error {
  return new Error(CLOSED_SESSION_ERROR);
}

function guardedTransactions(
  transactions: TransactionManager,
  isClosed: () => boolean,
): TransactionManager {
  return {
    withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
      if (isClosed()) return Promise.reject(closedSessionError());
      return transactions.withinTransaction(work);
    },
    withinActorTransaction<T>(actorId: ActorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
      if (isClosed()) return Promise.reject(closedSessionError());
      return transactions.withinActorTransaction(actorId, work);
    },
  };
}

export function composeVerifiedRequestSession(
  selection: VerifiedRequestSelection,
  resources: VerifiedRequestSessionResources,
): VerifiedRequestSession {
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let contextPromise: Promise<ExecutionContext> | undefined;
  return {
    selection,
    transactions: guardedTransactions(resources.transactions, () => closed),
    getExecutionContext(): Promise<ExecutionContext> {
      if (closed) return Promise.reject(closedSessionError());
      contextPromise ??= resources.resolveContext(selection);
      return contextPromise;
    },
    close(): Promise<void> {
      closed = true;
      closePromise ??= resources.close();
      return closePromise;
    },
  };
}

export async function createVerifiedRequestSession(
  supabase: RequestBoundSupabaseClient,
  selection: VerifiedRequestSelection,
): Promise<VerifiedRequestSession> {
  const connection = await createVerifiedRuntimeDatabaseConnection();
  const transactions = new DrizzleTransactionManager(connection);
  const resolver = createTransactionalExecutionContextResolver(
    createSupabaseAuthenticatedActorProvider(supabase),
    transactions,
    createDrizzleOrganizationRepositoryFactory(),
  );
  return composeVerifiedRequestSession(selection, {
    transactions,
    resolveContext: (selected) => resolver.resolve(selected),
    close: () => connection.close(),
  });
}

export async function withVerifiedRequestSession<T>(
  supabase: RequestBoundSupabaseClient,
  selection: VerifiedRequestSelection,
  work: (session: VerifiedRequestSession) => Promise<T>,
  sessionFactory: VerifiedRequestSessionFactory = createVerifiedRequestSession,
): Promise<T> {
  const session = await sessionFactory(supabase, selection);
  let failed = false;
  try {
    return await work(session);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) await session.close().catch(() => {});
    else await session.close();
  }
}
