import { createCatalogRequestRuntime } from "../modules/catalog";
import {
  archiveBundleAction,
  archiveProductAction,
  createBundleAction,
  createProductAction,
  updateBundlePricingAction,
  updateProductPricingAction,
} from "./actions/catalog-actions";
import {
  CatalogWorkspace,
  createCatalogErrorViewModel,
  createCatalogWorkspaceViewModel,
  type CatalogWorkspaceActions,
} from "./presentation/catalog";
import { parseCatalogSelection } from "./server/catalog-selection";
import { createRequestSupabaseClient } from "./server/supabase";

export const dynamic = "force-dynamic";

type PageSearchParams = Record<string, string | string[] | undefined>;

function displayName(user: {
  readonly email?: string;
  readonly user_metadata?: { readonly full_name?: unknown; readonly name?: unknown };
}): string {
  const candidate = user.user_metadata?.full_name ?? user.user_metadata?.name;
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  const emailName = user.email?.split("@")[0]?.trim();
  return emailName || "Signed-in user";
}

export default async function HomePage({
  searchParams,
}: {
  readonly searchParams: Promise<PageSearchParams>;
}) {
  const params = await searchParams;
  const parsed = parseCatalogSelection(params);
  if (!parsed.ok) {
    return (
      <CatalogWorkspace
        viewModel={createCatalogErrorViewModel(
          "A valid Business and Location selection is required. The server will verify both against your active membership.",
        )}
      />
    );
  }

  let runtime: Awaited<ReturnType<typeof createCatalogRequestRuntime>> | undefined;
  try {
    const supabase = await createRequestSupabaseClient();
    const auth = await supabase.auth.getUser();
    if (auth.error || !auth.data.user) {
      return <CatalogWorkspace viewModel={createCatalogErrorViewModel("Sign in with an active Business membership to view the Catalog.")} />;
    }

    runtime = await createCatalogRequestRuntime(supabase, parsed.selection);
    const context = await runtime.getExecutionContext();
    const [products, bundles] = await Promise.all([
      runtime.queries.listProducts(context.businessId),
      runtime.queries.listBundles(context.businessId),
    ]);
    const actions: CatalogWorkspaceActions = {
      createProduct: createProductAction.bind(null, parsed.selection),
      createBundle: createBundleAction.bind(null, parsed.selection),
      archiveProduct: archiveProductAction.bind(null, parsed.selection),
      archiveBundle: archiveBundleAction.bind(null, parsed.selection),
      updateProductPricing: updateProductPricingAction.bind(null, parsed.selection),
      updateBundlePricing: updateBundlePricingAction.bind(null, parsed.selection),
    };
    return (
      <CatalogWorkspace
        actions={actions}
        viewModel={createCatalogWorkspaceViewModel({
          context,
          actorDisplayName: displayName(auth.data.user),
          products,
          bundles,
        })}
      />
    );
  } catch {
    return <CatalogWorkspace viewModel={createCatalogErrorViewModel("Catalog data could not be loaded. No business data was changed.")} />;
  } finally {
    await runtime?.close();
  }
}
