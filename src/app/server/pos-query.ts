import "server-only";

import {
  createCatalogRequestRuntime,
  type CatalogRequestSelection,
} from "../../modules/catalog";
import {
  createInventoryRequestRuntime,
} from "../../modules/inventory";
import type { RequestBoundSupabaseClient } from "../../modules/organization";
import {
  createPosWorkspaceViewModel,
} from "../presentation/pos/pos-view-model-adapter";
import type { PosWorkspaceViewModel } from "../presentation/pos/pos-view-model";

/**
 * Composes the accepted Catalog and Inventory query services into the small
 * operational projection needed by POS. The projection deliberately omits
 * cost, audit history, raw image metadata, and other protected fields before
 * crossing into the client component.
 */
export async function loadPosWorkspaceViewModel(input: {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
}): Promise<PosWorkspaceViewModel> {
  let catalogRuntime: Awaited<ReturnType<typeof createCatalogRequestRuntime>> | undefined;
  let inventoryRuntime: Awaited<ReturnType<typeof createInventoryRequestRuntime>> | undefined;
  try {
    catalogRuntime = await createCatalogRequestRuntime(input.supabase, input.selection);
    inventoryRuntime = await createInventoryRequestRuntime(input.supabase, input.selection);
    const context = await catalogRuntime.getExecutionContext();
    const inventoryContext = await inventoryRuntime.getExecutionContext();
    if (
      context.businessId !== inventoryContext.businessId
      || context.locationId !== inventoryContext.locationId
      || context.actorId !== inventoryContext.actorId
    ) {
      throw new Error("POS context changed during read projection");
    }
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
  } finally {
    await catalogRuntime?.close();
    await inventoryRuntime?.close();
  }
}
