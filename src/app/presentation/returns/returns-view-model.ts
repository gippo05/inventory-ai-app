import type { CatalogActorViewModel } from "../catalog/catalog-view-model";
import type { ReturnDetail, ReturnList, ReturnableOrder } from "../../../modules/sales";

export type ReturnOperation = "create" | "receive" | "inspect" | "requestRefund" | "approveRefund" | "rejectRefund";
export type ReturnMutationState = { readonly status: "IDLE" } | { readonly status: "SUCCESS"; readonly message: string; readonly returnId?: string } | { readonly status: "ERROR"; readonly message: string; readonly code: string };
export type ReturnAction = (previous: ReturnMutationState, form: FormData) => Promise<ReturnMutationState>;
export interface ReturnsViewModel {
  readonly actor: CatalogActorViewModel;
  readonly selection: { readonly businessId: string; readonly locationId: string };
  readonly canRecord: boolean; readonly canInspect: boolean; readonly canRequestRefund: boolean; readonly canApproveRefund: boolean;
  readonly list?: ReturnList; readonly detail?: ReturnDetail; readonly order?: ReturnableOrder;
}
export type ReturnActions = Readonly<Record<ReturnOperation, ReturnAction>>;
