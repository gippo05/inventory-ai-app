import {
  createCatalogRequestRuntimeFromSession,
  type CatalogRequestSelection,
} from "../../modules/catalog";
import {
  createInventoryRequestRuntimeFromSession,
} from "../../modules/inventory";
import {
  Capability,
  hasCapability,
  withVerifiedRequestSession,
  type RequestBoundSupabaseClient,
  type VerifiedRequestSessionFactory,
} from "../../modules/organization";
import {
  createPosWorkspaceViewModel,
} from "../presentation/pos/pos-view-model-adapter";
import type { PosWorkspaceViewModel } from "../presentation/pos/pos-view-model";
import {
  createWholesaleWorkspaceViewModel,
} from "../presentation/orders/orders-view-model-adapter";
import type { WholesaleWorkspaceViewModel } from "../presentation/orders/orders-view-model";
import {
  createInventoryWorkspaceViewModel,
} from "../presentation/inventory";
import type { InventoryWorkspaceViewModel } from "../presentation/inventory";

export interface PosWorkspaceLoadInput {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
  readonly createSession?: VerifiedRequestSessionFactory;
}

export function loadComposedPosWorkspaceViewModel(input: PosWorkspaceLoadInput): Promise<PosWorkspaceViewModel> {
  return withVerifiedRequestSession(input.supabase, input.selection, async (session) => {
    const context = await session.getExecutionContext();
    const catalogRuntime = createCatalogRequestRuntimeFromSession(session);
    const inventoryRuntime = createInventoryRequestRuntimeFromSession(session);
    const [products, bundles, snapshot] = await Promise.all([
      catalogRuntime.queries.listProducts(context.businessId),
      catalogRuntime.queries.listBundles(context.businessId),
      inventoryRuntime.queries.snapshot(context.businessId, context.locationId),
    ]);
    return createPosWorkspaceViewModel({
      context,
      actorDisplayName: input.actorDisplayName,
      products,
      bundles,
      snapshot,
    });
  }, input.createSession);
}

export interface WholesaleWorkspaceLoadInput {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
  readonly createSession?: VerifiedRequestSessionFactory;
}

export function loadComposedWholesaleWorkspaceViewModel(input: WholesaleWorkspaceLoadInput): Promise<WholesaleWorkspaceViewModel> {
  return withVerifiedRequestSession(input.supabase, input.selection, async (session) => {
    const context = await session.getExecutionContext();
    if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) {
      throw new Error("Wholesale management capability is required");
    }
    const catalogRuntime = createCatalogRequestRuntimeFromSession(session);
    const inventoryRuntime = createInventoryRequestRuntimeFromSession(session);
    const [products, bundles, snapshot] = await Promise.all([
      catalogRuntime.queries.listProducts(context.businessId),
      catalogRuntime.queries.listBundles(context.businessId),
      inventoryRuntime.queries.snapshot(context.businessId, context.locationId),
    ]);
    return createWholesaleWorkspaceViewModel({
      context,
      actorDisplayName: input.actorDisplayName,
      products,
      bundles,
      snapshot,
    });
  }, input.createSession);
}

export interface InventoryWorkspaceLoadInput {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
  readonly createSession?: VerifiedRequestSessionFactory;
}

export function loadComposedInventoryWorkspaceViewModel(input: InventoryWorkspaceLoadInput): Promise<InventoryWorkspaceViewModel> {
  return withVerifiedRequestSession(input.supabase, input.selection, async (session) => {
    const context = await session.getExecutionContext();
    const catalogRuntime = createCatalogRequestRuntimeFromSession(session);
    const inventoryRuntime = createInventoryRequestRuntimeFromSession(session);
    const [snapshot, products, bundles] = await Promise.all([
      inventoryRuntime.queries.snapshot(context.businessId, context.locationId),
      catalogRuntime.queries.listProducts(context.businessId),
      catalogRuntime.queries.listBundles(context.businessId),
    ]);
    return createInventoryWorkspaceViewModel({
      context,
      actorDisplayName: input.actorDisplayName,
      products,
      bundles,
      snapshot,
    });
  }, input.createSession);
}
