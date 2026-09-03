import "server-only";

import {
  createCatalogRequestRuntime,
  type CatalogRequestSelection,
} from "../../modules/catalog";
import {
  createInventoryRequestRuntime,
} from "../../modules/inventory";
import {
  createSalesRequestRuntime,
} from "../../modules/sales";
import { Capability, hasCapability, type RequestBoundSupabaseClient } from "../../modules/organization";
import {
  createWholesaleWorkspaceViewModel,
} from "../presentation/orders/orders-view-model-adapter";
import type { WholesaleWorkspaceViewModel } from "../presentation/orders/orders-view-model";

export async function loadWholesaleWorkspaceViewModel(input: {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
}): Promise<WholesaleWorkspaceViewModel> {
  let salesRuntime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  let catalogRuntime: Awaited<ReturnType<typeof createCatalogRequestRuntime>> | undefined;
  let inventoryRuntime: Awaited<ReturnType<typeof createInventoryRequestRuntime>> | undefined;
  try {
    salesRuntime = await createSalesRequestRuntime(input.supabase, input.selection);
    const context = await salesRuntime.getExecutionContext();
    if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) {
      throw new Error("Wholesale management capability is required");
    }

    catalogRuntime = await createCatalogRequestRuntime(input.supabase, input.selection);
    inventoryRuntime = await createInventoryRequestRuntime(input.supabase, input.selection);
    const catalogContext = await catalogRuntime.getExecutionContext();
    const inventoryContext = await inventoryRuntime.getExecutionContext();
    if (
      context.actorId !== catalogContext.actorId
      || context.actorId !== inventoryContext.actorId
      || context.businessId !== catalogContext.businessId
      || context.businessId !== inventoryContext.businessId
      || context.locationId !== catalogContext.locationId
      || context.locationId !== inventoryContext.locationId
    ) {
      throw new Error("Wholesale context changed during read projection");
    }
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
  } finally {
    await salesRuntime?.close();
    await catalogRuntime?.close();
    await inventoryRuntime?.close();
  }
}
