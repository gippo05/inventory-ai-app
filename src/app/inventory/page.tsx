import { InventoryWorkspace, createInventoryErrorViewModel } from "../presentation/inventory";
import { loadComposedInventoryWorkspaceViewModel } from "../server/composed-workspace-queries";
import { parseCatalogSelection } from "../server/catalog-selection";
import { createRequestSupabaseClient } from "../server/supabase";

export const dynamic = "force-dynamic";

type PageSearchParams = Record<string, string | string[] | undefined>;

function displayName(user: {
  readonly email?: string;
  readonly user_metadata?: { readonly full_name?: unknown; readonly name?: unknown };
}): string {
  const candidate = user.user_metadata?.full_name ?? user.user_metadata?.name;
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  return user.email?.split("@")[0]?.trim() || "Signed-in user";
}

export default async function InventoryPage({
  searchParams,
}: {
  readonly searchParams: Promise<PageSearchParams>;
}) {
  const params = await searchParams;
  const parsed = parseCatalogSelection(params);
  if (!parsed.ok) {
    return <InventoryWorkspace viewModel={createInventoryErrorViewModel("A valid Business and Location selection is required. The server will verify both against your active membership.")} />;
  }

  try {
    const supabase = await createRequestSupabaseClient();
    const auth = await supabase.auth.getUser();
    if (auth.error || !auth.data.user) {
      return <InventoryWorkspace viewModel={createInventoryErrorViewModel("Sign in with an active Business membership to view Inventory.")} />;
    }

    const viewModel = await loadComposedInventoryWorkspaceViewModel({
      supabase,
      selection: parsed.selection,
      actorDisplayName: displayName(auth.data.user),
    });
    return <InventoryWorkspace viewModel={viewModel} />;
  } catch {
    return <InventoryWorkspace viewModel={createInventoryErrorViewModel("Inventory data could not be loaded. No business data was changed.")} />;
  }
}
