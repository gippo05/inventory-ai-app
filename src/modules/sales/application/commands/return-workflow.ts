import { randomUUID } from "node:crypto";
import { Capability, hasCapability } from "../../../organization";
import { InventoryReturnWriterError, type InventoryReturnWriterErrorCode, type InventoryReturnWriterFactory } from "../../../inventory";
import { asProductId, type ProductId } from "../../../catalog";
import { systemClock, type Clock } from "../../../../shared/primitives/clock";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { Money, V1_OPERATING_CURRENCY, type MoneySnapshot } from "../../../../shared/primitives/money";
import { TransactionCommitError, type TransactionCommitErrorReason, type TransactionContext, type TransactionManager, type TransactionOperation } from "../../../../shared/primitives/transaction";
import { asOrderId } from "../../domain/identifiers";
import { ReturnWorkflowError, type ReturnWorkflowErrorCode, assertInspection, assertRefundAmount, assertReturnQuantity, deriveRefundState, expandHistoricalBundleComponents } from "../../domain/returns";
import type { ReturnItemRecord, ReturnRepository, ReturnRepositoryFactory } from "../ports/return-repository";
import { SalesRepositoryError, type SalesIdempotencyRecord } from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const CREATE_RETURN_OPERATION_NAMESPACE = "sales.create-return";
export const RECEIVE_RETURN_OPERATION_NAMESPACE = "sales.receive-return";
export const INSPECT_RETURN_OPERATION_NAMESPACE = "sales.inspect-return";
export const REQUEST_REFUND_OPERATION_NAMESPACE = "sales.request-refund";
export const APPROVE_REFUND_OPERATION_NAMESPACE = "sales.approve-refund";
export const REJECT_REFUND_OPERATION_NAMESPACE = "sales.reject-refund";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DIGITS = /^\d+$/u;
const MAX_QUANTITY = BigInt("9223372036854775807");
type PersistedValue = SalesIdempotencyRecord["outcome"];
interface KeyedCommand { readonly idempotencyKey: string }
export interface CreateReturnCommand extends KeyedCommand { readonly orderId:string; readonly items:readonly {readonly orderItemId:string;readonly quantity:bigint}[]; readonly reason:string }
export interface ReceiveReturnCommand extends KeyedCommand { readonly returnId:string; readonly returnItemId:string }
export interface InspectReturnCommand extends ReceiveReturnCommand { readonly sellableQuantity:bigint; readonly unsellableQuantity:bigint; readonly inspectionNote?:string|null }
export interface RequestRefundCommand extends KeyedCommand { readonly orderId:string; readonly amount:Money; readonly reason:string; readonly returnId?:string|null; readonly returnItemId?:string|null }
export interface DecideRefundCommand extends KeyedCommand {readonly refundRequestId:string}
export interface CreateReturnResult {
  readonly returnId:string;readonly orderId:string;readonly recordedAt:string;
  readonly items:readonly {readonly returnItemId:string;readonly orderItemId:string;readonly quantity:string;readonly state:"RECORDED"}[];
}
export interface ReturnTransitionResult {
  readonly returnId:string;readonly returnItemId:string;readonly orderId:string;readonly state:"RECEIVED"|"INSPECTED";
  readonly transitionedAt:string;readonly sellableQuantity?:string;readonly unsellableQuantity?:string;
}
export interface RefundResult {
  readonly orderId:string;readonly refundRequestId:string;readonly status:"PENDING"|"APPROVED"|"REJECTED";
  readonly refundId?:string;readonly amount:ReturnType<Money["toSnapshot"]>;readonly at:string;
}

interface ReturnRunSpec<T extends object> {
  readonly operation: TransactionOperation; readonly capability: Capability; readonly key: string; readonly semantic: unknown;
  readonly decodeOutcome: (value: PersistedValue) => T;
  readonly work: (repository: ReturnRepository, context: ExecutionContext, transaction: TransactionContext) => Promise<{ result: T; orderId: string; eventType: string }>;
}
interface CommittedOutcomeContext { readonly record: SalesIdempotencyRecord; readonly operation: TransactionOperation; readonly fingerprint: string }
abstract class ReturnCommandBase {
  constructor(protected readonly contexts:SalesExecutionContextProvider,protected readonly transactions:TransactionManager,
    protected readonly repositories:ReturnRepositoryFactory,protected readonly inventoryWriters:InventoryReturnWriterFactory,
    protected readonly clock:Clock=systemClock) {}
  protected async run<T extends object>(spec: ReturnRunSpec<T>): Promise<T> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new ReturnWorkflowError("UNAUTHENTICATED");
    if (!hasCapability(context.role, spec.capability)) throw new ReturnWorkflowError("NOT_AUTHORIZED");
    const idempotencyKey = text(spec.key, true);
    if (!idempotencyKey || idempotencyKey.length > 200) throw new ReturnWorkflowError("INVALID_STATE");
    const fingerprint = JSON.stringify({ operation: spec.operation, businessId: context.businessId, locationId: context.locationId, semantic: spec.semantic });
    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        transaction.withOperationScope(spec.operation, (scopedTransaction) => this.executeScoped({ scopedTransaction, context, idempotencyKey, fingerprint, spec })));
    } catch (error) {
      if (!(error instanceof Error)) throw new ReturnWorkflowError("PERSISTENCE_FAILED", { cause: error });
      throw mapReturnWorkflowError(error);
    }
  }
  private async executeScoped<T extends object>(input: {
    readonly scopedTransaction: TransactionContext; readonly context: ExecutionContext; readonly idempotencyKey: string; readonly fingerprint: string; readonly spec: ReturnRunSpec<T>;
  }): Promise<T> {
    const { scopedTransaction, context, idempotencyKey, fingerprint, spec } = input;
    const repository = this.repositories.forTransaction(scopedTransaction);
    const claim = await repository.claimIdempotency({ businessId: context.businessId, operationNamespace: spec.operation, idempotencyKey, requestFingerprint: fingerprint, actorId: context.actorId });
    if (claim.kind === "COMMITTED") return readCommittedOutcome({ record: claim.record, operation: spec.operation, fingerprint }, spec.decodeOutcome);
    const { result, orderId, eventType } = await spec.work(repository, context, scopedTransaction);
    await repository.appendOutboxEvent({
      id: randomUUID(), businessId: context.businessId, aggregateType: spec.operation.includes("refund") ? "REFUND" : "RETURN", aggregateId: asOrderId(orderId), eventType,
      payload: { ...result, businessId: context.businessId, locationId: context.locationId, actorId: context.actorId }, actorId: context.actorId, operationNamespace: spec.operation, idempotencyKey,
    });
    await repository.completeIdempotency(claim.recordId, { operation: spec.operation, result });
    return result;
  }
}

function ownValue(record: PersistedValue, key: string): PersistedValue {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(record, key);
  return desc && "value" in desc ? desc.value : undefined;
}
function readCommittedOutcome<T extends object>(context: CommittedOutcomeContext, decodeResult: (value: PersistedValue) => T): T {
  if (context.record.requestFingerprint !== context.fingerprint) throw new ReturnWorkflowError("IDEMPOTENCY_CONFLICT");
  if (ownValue(context.record.outcome, "operation") !== context.operation) throw new ReturnWorkflowError("INVALID_STATE");
  return decodeResult(ownValue(context.record.outcome, "result"));
}
function decodeCreateReturnOutcome(value: PersistedValue): CreateReturnResult {
  const rawItems = ownValue(value, "items");
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new ReturnWorkflowError("INVALID_STATE");
  const items = rawItems.map((item) => {
    if (ownValue(item, "state") !== "RECORDED") throw new ReturnWorkflowError("INVALID_STATE");
    return { returnItemId: id(ownValue(item, "returnItemId")), orderItemId: id(ownValue(item, "orderItemId")), quantity: quantityText(ownValue(item, "quantity"), false), state: "RECORDED" as const };
  });
  return { returnId: id(ownValue(value, "returnId")), orderId: id(ownValue(value, "orderId")), recordedAt: timestampText(ownValue(value, "recordedAt")), items };
}
function decodeTransitionOutcome(value: PersistedValue, expectedState: "RECEIVED" | "INSPECTED"): ReturnTransitionResult {
  if (ownValue(value, "state") !== expectedState) throw new ReturnWorkflowError("INVALID_STATE");
  const orderId = id(ownValue(value, "orderId")), returnId = id(ownValue(value, "returnId")), returnItemId = id(ownValue(value, "returnItemId")), transitionedAt = timestampText(ownValue(value, "transitionedAt"));
  if (expectedState === "RECEIVED") { if (ownValue(value, "sellableQuantity") !== undefined || ownValue(value, "unsellableQuantity") !== undefined) throw new ReturnWorkflowError("INVALID_STATE"); return { returnId, returnItemId, orderId, state: "RECEIVED", transitionedAt }; }
  return { returnId, returnItemId, orderId, state: "INSPECTED", transitionedAt, sellableQuantity: quantityText(ownValue(value, "sellableQuantity"), true), unsellableQuantity: quantityText(ownValue(value, "unsellableQuantity"), true) };
}
function decodeRefundOutcome(value: PersistedValue, expectedStatus: "PENDING" | "APPROVED" | "REJECTED"): RefundResult {
  if (ownValue(value, "status") !== expectedStatus) throw new ReturnWorkflowError("INVALID_STATE");
  const rawAmount = ownValue(value, "amount");
  if (ownValue(rawAmount, "currency") !== V1_OPERATING_CURRENCY) throw new ReturnWorkflowError("INVALID_STATE");
  const at = timestampText(ownValue(value, "at")), orderId = id(ownValue(value, "orderId")), refundRequestId = id(ownValue(value, "refundRequestId"));
  const amount: MoneySnapshot = { minorUnits: quantityText(ownValue(rawAmount, "minorUnits"), false), currency: V1_OPERATING_CURRENCY };
  if (expectedStatus === "APPROVED") return { orderId, refundRequestId, status: "APPROVED", refundId: id(ownValue(value, "refundId")), amount, at };
  if (ownValue(value, "refundId") !== undefined) throw new ReturnWorkflowError("INVALID_STATE");
  return { orderId, refundRequestId, status: expectedStatus, amount, at };
}

export class CreateReturn extends ReturnCommandBase {
  async execute(command:CreateReturnCommand):Promise<CreateReturnResult> {
    const orderId=id(command.orderId);const reason=text(command.reason,true)!;
    if(!Array.isArray(command.items)||command.items.length===0||command.items.length>100)throw new ReturnWorkflowError("INVALID_QUANTITY");
    const items=command.items.map(item=>{
      if(ownValue(item,"orderItemId")===undefined)throw new ReturnWorkflowError("INVALID_STATE");
      return {orderItemId:id(item.orderItemId),quantity:quantity(item.quantity)};
    }).toSorted((a,b)=>a.orderItemId.localeCompare(b.orderItemId));
    if(new Set(items.map(i=>i.orderItemId)).size!==items.length)throw new ReturnWorkflowError("INVALID_QUANTITY");
    return await this.run({
      operation: CREATE_RETURN_OPERATION_NAMESPACE, capability: Capability.RECORD_RETURNS, key: command.idempotencyKey,
      semantic: { orderId, reason, items: items.map(i => ({ ...i, quantity: i.quantity.toString() })) },
      decodeOutcome: decodeCreateReturnOutcome,
      work: async(repository,context)=>{
        const order=await repository.lockOrderForWholesale(context.businessId,context.locationId,asOrderId(orderId));
        if(!order)throw new ReturnWorkflowError("ORDER_NOT_FOUND");
        if(order.fulfillmentStatus!=="FULFILLED")throw new ReturnWorkflowError("INVALID_STATE");
        const sources=await repository.listReturnSourceItems(context.businessId,orderId);
        const returnId=randomUUID();const at=this.clock.now();
        const recorded:ReturnItemRecord[]=items.map(item=>{
          const source=sources.find(s=>s.id===item.orderItemId);if(!source)throw new ReturnWorkflowError("INVALID_STATE");
          assertReturnQuantity(item.quantity,source.quantity,source.returnedQuantity);
          return {id:randomUUID(),businessId:context.businessId,locationId:context.locationId,returnId,orderId,orderItemId:item.orderItemId,
            quantity:item.quantity,state:"RECORDED",targetType:source.targetType,targetId:source.targetId,
            historicalComponents:source.historicalComponents,historicalBundleSource:source.historicalBundleSource,
            receivedBy:null,receivedAt:null,sellableQuantity:null,unsellableQuantity:null,
            inspectedBy:null,inspectedAt:null,inspectionNote:null};
        });
        await repository.createReturn({id:returnId,businessId:context.businessId,locationId:context.locationId,orderId,reason,requestedBy:context.actorId,recordedAt:at},recorded);
        return {orderId,eventType:"sales.return_recorded.v1",result:{returnId,orderId,recordedAt:at.toISOString(),items:recorded.map(i=>({returnItemId:i.id,orderItemId:i.orderItemId,quantity:i.quantity.toString(),state:"RECORDED" as const}))}};
      },
    });
  }
}
export class ReceiveReturn extends ReturnCommandBase {
  async execute(command:ReceiveReturnCommand):Promise<ReturnTransitionResult> {
    const returnId=id(command.returnId),returnItemId=id(command.returnItemId);
    return await this.run({
      operation: RECEIVE_RETURN_OPERATION_NAMESPACE, capability: Capability.RECORD_RETURNS, key: command.idempotencyKey,
      semantic: { returnId, returnItemId }, decodeOutcome: (raw) => decodeTransitionOutcome(raw, "RECEIVED"),
      work: async(repository,context)=>{
        const item=await lockItem(repository,context,returnId,returnItemId);
        if(item.state!=="RECORDED")throw new ReturnWorkflowError("INVALID_STATE");
        const at=this.clock.now();await repository.receiveReturnItem(item,context.actorId,at);
        return {orderId:item.orderId,eventType:"sales.return_received.v1",result:{returnId,returnItemId,orderId:item.orderId,state:"RECEIVED" as const,transitionedAt:at.toISOString()}};
      },
    });
  }
}
export class InspectReturn extends ReturnCommandBase {
  async execute(command:InspectReturnCommand):Promise<ReturnTransitionResult> {
    const returnId=id(command.returnId),returnItemId=id(command.returnItemId);
    const sellableQuantity=quantity(command.sellableQuantity,true),unsellableQuantity=quantity(command.unsellableQuantity,true);
    const inspectionNote=text(command.inspectionNote??null,false);
    return await this.run({
      operation: INSPECT_RETURN_OPERATION_NAMESPACE, capability: Capability.MANAGE_RETURNS, key: command.idempotencyKey,
      semantic: { returnId, returnItemId, sellableQuantity: sellableQuantity.toString(), unsellableQuantity: unsellableQuantity.toString(), inspectionNote },
      decodeOutcome: (raw) => decodeTransitionOutcome(raw, "INSPECTED"),
      work: async(repository,context,tx)=>{
        const item=await lockItem(repository,context,returnId,returnItemId);
        assertInspection(item.state,item.quantity,sellableQuantity,unsellableQuantity);
        let demands: readonly { readonly productId: ProductId; readonly quantity: bigint }[] = [];
        if (sellableQuantity > BigInt(0)) {
          if (item.targetType === "BUNDLE") {
            if (!item.historicalComponents || !item.historicalBundleSource) throw new ReturnWorkflowError("HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE");
            try {
              demands = expandHistoricalBundleComponents(item.historicalComponents, sellableQuantity)
                .map((demand) => ({ productId: asProductId(demand.productId), quantity: demand.quantity }));
            } catch (error) {
              if (error instanceof ReturnWorkflowError) throw error;
              throw new ReturnWorkflowError("HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE");
            }
          } else demands = [{ productId: asProductId(item.targetId), quantity: sellableQuantity }];
        }
        const at=this.clock.now();await repository.inspectReturnItem(item,sellableQuantity,unsellableQuantity,context.actorId,at,inspectionNote);
        if(sellableQuantity>BigInt(0)) {
          await this.inventoryWriters.forTransaction(tx).restockReturned({executionContext:context,returnId,returnItemId,orderId:item.orderId,
            orderItemId:item.orderItemId,demands,historicalBundleSource:item.historicalBundleSource,
            operationNamespace:INSPECT_RETURN_OPERATION_NAMESPACE,idempotencyKey:command.idempotencyKey.trim()});
        }
        return {orderId:item.orderId,eventType:"sales.return_inspected.v1",result:{returnId,returnItemId,orderId:item.orderId,state:"INSPECTED" as const,
          transitionedAt:at.toISOString(),sellableQuantity:sellableQuantity.toString(),unsellableQuantity:unsellableQuantity.toString()}};
      },
    });
  }
}
export class RequestRefund extends ReturnCommandBase {
  async execute(command:RequestRefundCommand):Promise<RefundResult> {
    const orderId=id(command.orderId),reason=text(command.reason,true)!;
    const returnId=optionalId(command.returnId),returnItemId=optionalId(command.returnItemId);
    if(returnItemId&&!returnId)throw new ReturnWorkflowError("INVALID_STATE");
    if(!(command.amount instanceof Money))throw new ReturnWorkflowError("INVALID_REFUND_AMOUNT");
    assertRefundAmount(command.amount,Money.fromMinorUnits(MAX_QUANTITY,"PHP"));
    return await this.run({
      operation: REQUEST_REFUND_OPERATION_NAMESPACE, capability: Capability.REQUEST_REFUNDS, key: command.idempotencyKey,
      semantic: { orderId, reason, returnId, returnItemId, amount: command.amount.toSnapshot() },
      decodeOutcome: (raw) => decodeRefundOutcome(raw, "PENDING"),
      work: async(repository,context)=>{
        const order=await repository.lockOrderForWholesale(context.businessId,context.locationId,asOrderId(orderId));
        if(!order)throw new ReturnWorkflowError("ORDER_NOT_FOUND");
        if(returnId&&!await repository.validateReturnLink(context.businessId,context.locationId,orderId,returnId,returnItemId))throw new ReturnWorkflowError("RETURN_NOT_FOUND");
        const state=await refundable(repository,context,orderId);assertRefundAmount(command.amount,state.refundableAmount);
        const at=this.clock.now(),refundRequestId=randomUUID();
        await repository.createRefundRequest({id:refundRequestId,businessId:context.businessId,locationId:context.locationId,orderId,returnId,returnItemId,
          amount:command.amount,reason,status:"PENDING",requestedBy:context.actorId,requestedAt:at,decidedBy:null,decidedAt:null});
        return {orderId,eventType:"sales.refund_requested.v1",result:{orderId,refundRequestId,status:"PENDING" as const,amount:command.amount.toSnapshot(),at:at.toISOString()}};
      },
    });
  }
}
abstract class DecideRefund extends ReturnCommandBase {
  protected decide(command:DecideRefundCommand,approve:boolean):Promise<RefundResult> {
    const refundRequestId=id(command.refundRequestId);
    const expectedStatus = approve ? "APPROVED" as const : "REJECTED" as const;
    return this.run({
      operation: approve ? APPROVE_REFUND_OPERATION_NAMESPACE : REJECT_REFUND_OPERATION_NAMESPACE, capability: Capability.APPROVE_REFUNDS,
      key: command.idempotencyKey, semantic: { refundRequestId }, decodeOutcome: (raw) => decodeRefundOutcome(raw, expectedStatus),
      work: async(repository,context)=>{
        const found=await repository.findRefundRequest(context.businessId,context.locationId,refundRequestId);
        if(!found)throw new ReturnWorkflowError("REFUND_REQUEST_NOT_FOUND");
        // WARNING: Lock the shared parent order before any child refund row; collections and all refunds share this lock order.
        const order=await repository.lockOrderForWholesale(context.businessId,context.locationId,asOrderId(found.orderId));
        if(!order)throw new ReturnWorkflowError("ORDER_NOT_FOUND");
        const request=await repository.lockRefundRequest(context.businessId,context.locationId,refundRequestId);
        if(!request||request.status!=="PENDING")throw new ReturnWorkflowError("INVALID_STATE");
        if(approve)assertRefundAmount(request.amount,(await refundable(repository,context,order.id)).refundableAmount);
        const at=this.clock.now(),status=expectedStatus;
        await repository.decideRefundRequest(request,status,context.actorId,at);
        const refundId=approve?randomUUID():undefined;
        if(refundId)await repository.createRefund({
          id:refundId,businessId:request.businessId,locationId:request.locationId,orderId:request.orderId,
          refundRequestId:request.id,returnId:request.returnId,returnItemId:request.returnItemId,
          amount:request.amount,approvedBy:context.actorId,refundedAt:at,
        });
        return {orderId:request.orderId,eventType:approve?"sales.refund_recorded.v1":"sales.refund_rejected.v1",
          result:refundId?{orderId:request.orderId,refundRequestId,status,refundId,amount:request.amount.toSnapshot(),at:at.toISOString()}:{orderId:request.orderId,refundRequestId,status,amount:request.amount.toSnapshot(),at:at.toISOString()}};
      },
    });
  }
}
export class ApproveRefund extends DecideRefund { execute(command:DecideRefundCommand):Promise<RefundResult>{return this.decide(command,true);} }
export class RejectRefund extends DecideRefund { execute(command:DecideRefundCommand):Promise<RefundResult>{return this.decide(command,false);} }

async function lockItem(repository:ReturnRepository,context:ExecutionContext,returnId:string,returnItemId:string):Promise<ReturnItemRecord> {
  const found=await repository.findReturnItem(context.businessId,context.locationId,returnId,returnItemId);
  if(!found)throw new ReturnWorkflowError("RETURN_NOT_FOUND");
  const order=await repository.lockOrderForWholesale(context.businessId,context.locationId,asOrderId(found.orderId));
  if(!order)throw new ReturnWorkflowError("ORDER_NOT_FOUND");
  const item=await repository.lockReturnItem(context.businessId,context.locationId,returnId,returnItemId);
  if(!item)throw new ReturnWorkflowError("RETURN_NOT_FOUND");return item;
}
async function refundable(repository:ReturnRepository,context:ExecutionContext,orderId:string) {
  const payments=await repository.listOrderPayments(context.businessId,asOrderId(orderId));
  const paid=Money.fromMinorUnits(payments.reduce((sum,p)=>sum+p.amount.minorUnits,BigInt(0)),"PHP");
  return deriveRefundState(paid,await repository.listRefundAmounts(context.businessId,orderId));
}
function id(value: PersistedValue): string { if (typeof value !== "string" || !UUID.test(value.trim())) throw new ReturnWorkflowError("INVALID_STATE"); return value.trim().toLowerCase(); }
function optionalId(value: string | null | undefined): string | null { return value === undefined || value === null ? null : id(value); }
function timestampText(value: PersistedValue): string { if (typeof value !== "string" || value.trim().length === 0 || Number.isNaN(Date.parse(value))) throw new ReturnWorkflowError("INVALID_STATE"); return value; }
function quantityText(value: PersistedValue, allowZero: boolean): string {
  if (typeof value !== "string" || !DIGITS.test(value)) throw new ReturnWorkflowError("INVALID_STATE");
  const parsed = BigInt(value);
  if (parsed < (allowZero ? BigInt(0) : BigInt(1)) || parsed > MAX_QUANTITY) throw new ReturnWorkflowError("INVALID_STATE");
  return value;
}
function quantity(value:bigint,zero=false):bigint {if(typeof value!=="bigint"||value<(zero?BigInt(0):BigInt(1))||value>MAX_QUANTITY)throw new ReturnWorkflowError("INVALID_QUANTITY");return value;}
function text(value:string|null,required:boolean):string|null {if(value===null&&!required)return null;if(typeof value!=="string"||value.trim().length>2000||(required&&!value.trim()))throw new ReturnWorkflowError("INVALID_STATE");return value.trim()||null;}
const COMMIT_ERROR_MAP = { NOT_AUTHORIZED: "NOT_AUTHORIZED", INVALID_STATE: "INVALID_STATE", CONFLICT: "PERSISTENCE_FAILED", PERSISTENCE_FAILED: "PERSISTENCE_FAILED" } as const satisfies Record<TransactionCommitErrorReason, ReturnWorkflowErrorCode>;
const WRITER_ERROR_MAP = { NOT_AUTHORIZED: "NOT_AUTHORIZED", VALIDATION_FAILED: "INVALID_STATE", INVALID_STATE: "INVALID_STATE", PERSISTENCE_FAILED: "PERSISTENCE_FAILED" } as const satisfies Record<InventoryReturnWriterErrorCode, ReturnWorkflowErrorCode>;

function mapReturnWorkflowError(error: Error): ReturnWorkflowError {
  if (error instanceof ReturnWorkflowError) return error;
  if (error instanceof TransactionCommitError) return new ReturnWorkflowError(COMMIT_ERROR_MAP[error.reason], { cause: error });
  if (error instanceof SalesRepositoryError) return new ReturnWorkflowError(error.code, { cause: error });
  if (error instanceof InventoryReturnWriterError) return new ReturnWorkflowError(WRITER_ERROR_MAP[error.code], { cause: error });
  return new ReturnWorkflowError("PERSISTENCE_FAILED", { cause: error });
}
