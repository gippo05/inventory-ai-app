import { randomUUID } from "node:crypto";
import { Capability, hasCapability } from "../../../organization";
import { InventoryReturnWriterError, type InventoryReturnWriterErrorCode, type InventoryReturnWriterFactory } from "../../../inventory";
import { asProductId, type ProductId } from "../../../catalog";
import { systemClock, type Clock } from "../../../../shared/primitives/clock";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { Money } from "../../../../shared/primitives/money";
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
interface KeyedCommand { readonly idempotencyKey: string }
export interface CreateReturnCommand extends KeyedCommand {
  readonly orderId:string; readonly items:readonly {readonly orderItemId:string;readonly quantity:bigint}[]; readonly reason:string;
}
export interface ReceiveReturnCommand extends KeyedCommand {readonly returnId:string;readonly returnItemId:string}
export interface InspectReturnCommand extends ReceiveReturnCommand {
  readonly sellableQuantity:bigint;readonly unsellableQuantity:bigint;readonly inspectionNote?:string|null;
}
export interface RequestRefundCommand extends KeyedCommand {
  readonly orderId:string;readonly amount:Money;readonly reason:string;readonly returnId?:string|null;readonly returnItemId?:string|null;
}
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

abstract class ReturnCommandBase {
  constructor(protected readonly contexts:SalesExecutionContextProvider,protected readonly transactions:TransactionManager,
    protected readonly repositories:ReturnRepositoryFactory,protected readonly inventoryWriters:InventoryReturnWriterFactory,
    protected readonly clock:Clock=systemClock) {}

  protected async run<T extends object>(operation:TransactionOperation,capability:Capability,key:string,semantic:unknown,
    work:(repository:ReturnRepository,context:ExecutionContext,transaction:TransactionContext)=>Promise<{result:T;orderId:string;eventType:string}>):Promise<T> {
    const context=await this.contexts.getExecutionContext();
    if(!context)throw new ReturnWorkflowError("UNAUTHENTICATED");
    if(!hasCapability(context.role,capability))throw new ReturnWorkflowError("NOT_AUTHORIZED");
    if(typeof key!=="string"||key.trim().length===0||key.trim().length>200)throw new ReturnWorkflowError("INVALID_STATE");
    const idempotencyKey=key.trim();
    const fingerprint=JSON.stringify({operation,businessId:context.businessId,locationId:context.locationId,semantic});
    try {
      return await this.transactions.withinActorTransaction(context.actorId,(transaction)=>
        transaction.withOperationScope(operation,(scopedTransaction)=>
          this.executeScoped(scopedTransaction,context,operation,idempotencyKey,fingerprint,work),
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw new ReturnWorkflowError("PERSISTENCE_FAILED", { cause: error });
      throw mapReturnWorkflowError(error);
    }
  }

  private async executeScoped<T extends object>(
    scopedTransaction: TransactionContext, context: ExecutionContext, operation: TransactionOperation,
    idempotencyKey: string, fingerprint: string,
    work: (repository: ReturnRepository, context: ExecutionContext, transaction: TransactionContext) => Promise<{ result: T; orderId: string; eventType: string }>,
  ): Promise<T> {
    const repository = this.repositories.forTransaction(scopedTransaction);
    const claim = await repository.claimIdempotency({
      businessId: context.businessId,
      operationNamespace: operation,
      idempotencyKey,
      requestFingerprint: fingerprint,
      actorId: context.actorId,
    });
    if (claim.kind === "COMMITTED") {
      return readCommittedOutcome<T>(claim.record, operation, fingerprint);
    }
    const { result, orderId, eventType } = await work(repository, context, scopedTransaction);
    await repository.appendOutboxEvent({
      id: randomUUID(),
      businessId: context.businessId,
      aggregateType: operation.includes("refund") ? "REFUND" : "RETURN",
      aggregateId: asOrderId(orderId),
      eventType,
      payload: { ...result, businessId: context.businessId, locationId: context.locationId, actorId: context.actorId },
      actorId: context.actorId,
      operationNamespace: operation,
      idempotencyKey,
    });
    await repository.completeIdempotency(claim.recordId, { operation, result });
    return result;
  }
}

function readCommittedOutcome<T extends object>(record: SalesIdempotencyRecord, operation: TransactionOperation, fingerprint: string): T {
  const saved = record.outcome as { operation?: unknown; result?: unknown } | null;
  if (record.requestFingerprint !== fingerprint) throw new ReturnWorkflowError("IDEMPOTENCY_CONFLICT");
  if (!saved || saved.operation !== operation || !saved.result || typeof saved.result !== "object") {
    throw new ReturnWorkflowError("INVALID_STATE");
  }
  return saved.result as T;
}

export class CreateReturn extends ReturnCommandBase {
  async execute(command:CreateReturnCommand):Promise<CreateReturnResult> {
    const orderId=id(command.orderId);const reason=text(command.reason,true)!;
    if(!Array.isArray(command.items)||command.items.length===0||command.items.length>100)throw new ReturnWorkflowError("INVALID_QUANTITY");
    const items=command.items.map(item=>{
      if(!item||typeof item!=="object"||Array.isArray(item))throw new ReturnWorkflowError("INVALID_STATE");
      const candidate=item as {readonly orderItemId?:unknown;readonly quantity?:unknown};
      return {orderItemId:id(candidate.orderItemId as string),quantity:quantity(candidate.quantity as bigint)};
    }).toSorted((a,b)=>a.orderItemId.localeCompare(b.orderItemId));
    if(new Set(items.map(i=>i.orderItemId)).size!==items.length)throw new ReturnWorkflowError("INVALID_QUANTITY");
    return await this.run(CREATE_RETURN_OPERATION_NAMESPACE,Capability.RECORD_RETURNS,command.idempotencyKey,
      {orderId,reason,items:items.map(i=>({...i,quantity:i.quantity.toString()}))},async(repository,context)=>{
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
      });
  }
}
export class ReceiveReturn extends ReturnCommandBase {
  async execute(command:ReceiveReturnCommand):Promise<ReturnTransitionResult> {
    const returnId=id(command.returnId),returnItemId=id(command.returnItemId);
    return await this.run(RECEIVE_RETURN_OPERATION_NAMESPACE,Capability.RECORD_RETURNS,command.idempotencyKey,{returnId,returnItemId},async(repository,context)=>{
      const item=await lockItem(repository,context,returnId,returnItemId);
      if(item.state!=="RECORDED")throw new ReturnWorkflowError("INVALID_STATE");
      const at=this.clock.now();await repository.receiveReturnItem(item,context.actorId,at);
      return {orderId:item.orderId,eventType:"sales.return_received.v1",result:{returnId,returnItemId,orderId:item.orderId,state:"RECEIVED" as const,transitionedAt:at.toISOString()}};
    });
  }
}
export class InspectReturn extends ReturnCommandBase {
  async execute(command:InspectReturnCommand):Promise<ReturnTransitionResult> {
    const returnId=id(command.returnId),returnItemId=id(command.returnItemId);
    const sellableQuantity=quantity(command.sellableQuantity,true),unsellableQuantity=quantity(command.unsellableQuantity,true);
    const inspectionNote=text(command.inspectionNote??null,false);
    return await this.run(INSPECT_RETURN_OPERATION_NAMESPACE,Capability.MANAGE_RETURNS,command.idempotencyKey,
      {returnId,returnItemId,sellableQuantity:sellableQuantity.toString(),unsellableQuantity:unsellableQuantity.toString(),inspectionNote},async(repository,context,tx)=>{
        const item=await lockItem(repository,context,returnId,returnItemId);
        assertInspection(item.state,item.quantity,sellableQuantity,unsellableQuantity);
        let demands: readonly { readonly productId: ProductId; readonly quantity: bigint }[] = [];
        if (sellableQuantity > BigInt(0)) {
          if (item.targetType === "BUNDLE") {
            if (!item.historicalComponents || !item.historicalBundleSource) {
              throw new ReturnWorkflowError("HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE");
            }
            try {
              demands = expandHistoricalBundleComponents(item.historicalComponents, sellableQuantity)
                .map((demand) => ({ productId: asProductId(demand.productId), quantity: demand.quantity }));
            } catch (error) {
              if (error instanceof ReturnWorkflowError) throw error;
              throw new ReturnWorkflowError("HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE");
            }
          } else {
            demands = [{ productId: asProductId(item.targetId), quantity: sellableQuantity }];
          }
        }
        const at=this.clock.now();await repository.inspectReturnItem(item,sellableQuantity,unsellableQuantity,context.actorId,at,inspectionNote);
         if(sellableQuantity>BigInt(0)) {
          await this.inventoryWriters.forTransaction(tx).restockReturned({executionContext:context,returnId,returnItemId,orderId:item.orderId,
            orderItemId:item.orderItemId,demands,historicalBundleSource:item.historicalBundleSource,
            operationNamespace:INSPECT_RETURN_OPERATION_NAMESPACE,idempotencyKey:command.idempotencyKey.trim()});
        }
        return {orderId:item.orderId,eventType:"sales.return_inspected.v1",result:{returnId,returnItemId,orderId:item.orderId,state:"INSPECTED" as const,
          transitionedAt:at.toISOString(),sellableQuantity:sellableQuantity.toString(),unsellableQuantity:unsellableQuantity.toString()}};
      });
  }
}
export class RequestRefund extends ReturnCommandBase {
  async execute(command:RequestRefundCommand):Promise<RefundResult> {
    const orderId=id(command.orderId),reason=text(command.reason,true)!;
    const returnId=optionalId(command.returnId),returnItemId=optionalId(command.returnItemId);
    if(returnItemId&&!returnId)throw new ReturnWorkflowError("INVALID_STATE");
    if(!(command.amount instanceof Money))throw new ReturnWorkflowError("INVALID_REFUND_AMOUNT");
     assertRefundAmount(command.amount,Money.fromMinorUnits(BigInt("9223372036854775807"),"PHP"));
    return await this.run(REQUEST_REFUND_OPERATION_NAMESPACE,Capability.REQUEST_REFUNDS,command.idempotencyKey,
      {orderId,reason,returnId,returnItemId,amount:command.amount.toSnapshot()},async(repository,context)=>{
        const order=await repository.lockOrderForWholesale(context.businessId,context.locationId,asOrderId(orderId));
        if(!order)throw new ReturnWorkflowError("ORDER_NOT_FOUND");
        if(returnId&&!await repository.validateReturnLink(context.businessId,context.locationId,orderId,returnId,returnItemId))throw new ReturnWorkflowError("RETURN_NOT_FOUND");
        const state=await refundable(repository,context,orderId);assertRefundAmount(command.amount,state.refundableAmount);
        const at=this.clock.now(),refundRequestId=randomUUID();
         await repository.createRefundRequest({id:refundRequestId,businessId:context.businessId,locationId:context.locationId,orderId,returnId,returnItemId,
           amount:command.amount,reason,status:"PENDING",requestedBy:context.actorId,requestedAt:at,decidedBy:null,decidedAt:null});
        return {orderId,eventType:"sales.refund_requested.v1",result:{orderId,refundRequestId,status:"PENDING" as const,amount:command.amount.toSnapshot(),at:at.toISOString()}};
      });
  }
}
abstract class DecideRefund extends ReturnCommandBase {
  protected decide(command:DecideRefundCommand,approve:boolean):Promise<RefundResult> {
    const refundRequestId=id(command.refundRequestId);
    return this.run(approve?APPROVE_REFUND_OPERATION_NAMESPACE:REJECT_REFUND_OPERATION_NAMESPACE,Capability.APPROVE_REFUNDS,command.idempotencyKey,
      {refundRequestId},async(repository,context)=>{
        const found=await repository.findRefundRequest(context.businessId,context.locationId,refundRequestId);
        if(!found)throw new ReturnWorkflowError("REFUND_REQUEST_NOT_FOUND");
        // WARNING: Lock the shared parent order before any child refund row; collections and all refunds share this lock order.
        const order=await repository.lockOrderForWholesale(context.businessId,context.locationId,asOrderId(found.orderId));
        if(!order)throw new ReturnWorkflowError("ORDER_NOT_FOUND");
        const request=await repository.lockRefundRequest(context.businessId,context.locationId,refundRequestId);
        if(!request||request.status!=="PENDING")throw new ReturnWorkflowError("INVALID_STATE");
        if(approve)assertRefundAmount(request.amount,(await refundable(repository,context,order.id)).refundableAmount);
        const at=this.clock.now(),status=approve?"APPROVED" as const:"REJECTED" as const;
        await repository.decideRefundRequest(request,status,context.actorId,at);
        const refundId=approve?randomUUID():undefined;
         if(refundId)await repository.createRefund({
           id:refundId,businessId:request.businessId,locationId:request.locationId,orderId:request.orderId,
           refundRequestId:request.id,returnId:request.returnId,returnItemId:request.returnItemId,
           amount:request.amount,approvedBy:context.actorId,refundedAt:at,
         });
        return {orderId:request.orderId,eventType:approve?"sales.refund_recorded.v1":"sales.refund_rejected.v1",
          result:refundId?{orderId:request.orderId,refundRequestId,status,refundId,amount:request.amount.toSnapshot(),at:at.toISOString()}:{orderId:request.orderId,refundRequestId,status,amount:request.amount.toSnapshot(),at:at.toISOString()}};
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
function id(value:string):string {if(typeof value!=="string"||!UUID.test(value.trim()))throw new ReturnWorkflowError("INVALID_STATE");return value.trim().toLowerCase();}
function optionalId(value:unknown):string|null {
  if(value===undefined||value===null)return null;
  if(typeof value!=="string")throw new ReturnWorkflowError("INVALID_STATE");
  return id(value);
}
function quantity(value:bigint,zero=false):bigint {if(typeof value!=="bigint"||value<(zero?BigInt(0):BigInt(1))||value>BigInt("9223372036854775807"))throw new ReturnWorkflowError("INVALID_QUANTITY");return value;}
function text(value:string|null,required:boolean):string|null {
  if(value===null&&!required)return null;
  if(typeof value!=="string"||value.trim().length>2000||(required&&!value.trim()))throw new ReturnWorkflowError("INVALID_STATE");
  return value.trim()||null;
}
const COMMIT_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  CONFLICT: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<TransactionCommitErrorReason, ReturnWorkflowErrorCode>;

const WRITER_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  VALIDATION_FAILED: "INVALID_STATE",
  INVALID_STATE: "INVALID_STATE",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<InventoryReturnWriterErrorCode, ReturnWorkflowErrorCode>;

function mapReturnWorkflowError(error: Error): ReturnWorkflowError {
  if (error instanceof ReturnWorkflowError) return error;
  if (error instanceof TransactionCommitError) return new ReturnWorkflowError(COMMIT_ERROR_MAP[error.reason], { cause: error });
  if (error instanceof SalesRepositoryError) return new ReturnWorkflowError(error.code, { cause: error });
  if (error instanceof InventoryReturnWriterError) return new ReturnWorkflowError(WRITER_ERROR_MAP[error.code], { cause: error });
  return new ReturnWorkflowError("PERSISTENCE_FAILED", { cause: error });
}
