import {
  createVerifiedRequestSession,
  type BorrowedRequestSession,
  type RequestBoundSupabaseClient,
} from "../../organization";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import {
  TransactionBoundCatalogCommerceReaderFactory,
  DrizzleCatalogRepositoryFactory,
} from "../../catalog";
import {
  DrizzleInventoryRepositoryFactory,
  TransactionBoundInventoryCommerceWriterFactory,
  TransactionBoundInventoryReturnWriterFactory,
  TransactionBoundWholesaleInventoryCommerceWriterFactory,
} from "../../inventory";
import { CompletePhysicalSale } from "../application/commands/complete-physical-sale";
import { CreateWholesaleOrder } from "../application/commands/create-wholesale-order";
import {
  CancelWholesaleOrder,
  FulfillWholesaleOrder,
} from "../application/commands/wholesale-order-lifecycle";
import { RecordOrderPayment } from "../application/commands/record-order-payment";
import {
  ApproveRefund,
  CreateReturn,
  InspectReturn,
  ReceiveReturn,
  RejectRefund,
  RequestRefund,
} from "../application/commands/return-workflow";
import { SalesOrderQueryService } from "../application/queries/order-queries";
import { SalesReturnQueryService } from "../application/queries/return-queries";
import { DrizzleSalesRepositoryFactory } from "./drizzle-sales-repository";
import { DrizzleSalesQueryRepositoryFactory } from "./drizzle-sales-query-repository";
import { DrizzleReturnRepositoryFactory } from "./drizzle-return-repository";
import { DrizzleReturnQueryRepositoryFactory } from "./drizzle-return-query-repository";

export interface SalesRequestSelection {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
}

export interface SalesRequestRuntime {
  readonly completePhysicalSale: CompletePhysicalSale;
  readonly createWholesaleOrder: CreateWholesaleOrder;
  readonly fulfillWholesaleOrder: FulfillWholesaleOrder;
  readonly cancelWholesaleOrder: CancelWholesaleOrder;
  readonly recordOrderPayment: RecordOrderPayment;
  readonly orders: SalesOrderQueryService;
  readonly createReturn: CreateReturn;
  readonly receiveReturn: ReceiveReturn;
  readonly inspectReturn: InspectReturn;
  readonly requestRefund: RequestRefund;
  readonly approveRefund: ApproveRefund;
  readonly rejectRefund: RejectRefund;
  readonly returns: SalesReturnQueryService;
  getExecutionContext(): Promise<ExecutionContext>;
  close(): Promise<void>;
}

function salesOrderServices(
  session: BorrowedRequestSession,
  salesRepositories: DrizzleSalesRepositoryFactory,
  salesQueryRepositories: DrizzleSalesQueryRepositoryFactory,
  catalogReaders: TransactionBoundCatalogCommerceReaderFactory,
  inventoryWriters: TransactionBoundInventoryCommerceWriterFactory,
  wholesaleInventoryWriters: TransactionBoundWholesaleInventoryCommerceWriterFactory,
): Pick<SalesRequestRuntime, "completePhysicalSale" | "createWholesaleOrder" | "fulfillWholesaleOrder" | "cancelWholesaleOrder" | "recordOrderPayment" | "orders"> {
  const contexts = { getExecutionContext: session.getExecutionContext };
  const transactions = session.transactions;
  return {
    completePhysicalSale: new CompletePhysicalSale(contexts, transactions, salesRepositories, catalogReaders, inventoryWriters),
    createWholesaleOrder: new CreateWholesaleOrder(contexts, transactions, salesRepositories, catalogReaders, wholesaleInventoryWriters),
    fulfillWholesaleOrder: new FulfillWholesaleOrder(contexts, transactions, salesRepositories, wholesaleInventoryWriters),
    cancelWholesaleOrder: new CancelWholesaleOrder(contexts, transactions, salesRepositories, wholesaleInventoryWriters),
    recordOrderPayment: new RecordOrderPayment(contexts, transactions, salesRepositories),
    orders: new SalesOrderQueryService(contexts, transactions, salesQueryRepositories),
  };
}

function salesReturnServices(
  session: BorrowedRequestSession,
  returnRepositories: DrizzleReturnRepositoryFactory,
  returnQueryRepositories: DrizzleReturnQueryRepositoryFactory,
  inventoryReturnWriters: TransactionBoundInventoryReturnWriterFactory,
): Pick<SalesRequestRuntime, "createReturn" | "receiveReturn" | "inspectReturn" | "requestRefund" | "approveRefund" | "rejectRefund" | "returns"> {
  const contexts = { getExecutionContext: session.getExecutionContext };
  const transactions = session.transactions;
  return {
    createReturn: new CreateReturn(contexts, transactions, returnRepositories, inventoryReturnWriters),
    receiveReturn: new ReceiveReturn(contexts, transactions, returnRepositories, inventoryReturnWriters),
    inspectReturn: new InspectReturn(contexts, transactions, returnRepositories, inventoryReturnWriters),
    requestRefund: new RequestRefund(contexts, transactions, returnRepositories, inventoryReturnWriters),
    approveRefund: new ApproveRefund(contexts, transactions, returnRepositories, inventoryReturnWriters),
    rejectRefund: new RejectRefund(contexts, transactions, returnRepositories, inventoryReturnWriters),
    returns: new SalesReturnQueryService(contexts, transactions, returnQueryRepositories),
  };
}

export function createSalesRequestRuntimeFromSession(session: BorrowedRequestSession): SalesRequestRuntime {
  return {
    ...salesOrderServices(
      session,
      new DrizzleSalesRepositoryFactory(),
      new DrizzleSalesQueryRepositoryFactory(),
      new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory()),
      new TransactionBoundInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory()),
      new TransactionBoundWholesaleInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory()),
    ),
    ...salesReturnServices(
      session,
      new DrizzleReturnRepositoryFactory(),
      new DrizzleReturnQueryRepositoryFactory(),
      new TransactionBoundInventoryReturnWriterFactory(new DrizzleInventoryRepositoryFactory()),
    ),
    getExecutionContext: session.getExecutionContext,
    close: () => Promise.resolve(),
  };
}

export async function createSalesRequestRuntime(
  supabase: RequestBoundSupabaseClient,
  selection: SalesRequestSelection,
): Promise<SalesRequestRuntime> {
  const session = await createVerifiedRequestSession(supabase, selection);
  const runtime = createSalesRequestRuntimeFromSession(session);
  return { ...runtime, close: () => session.close() };
}
