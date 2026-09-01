import { completePhysicalSaleAction } from "../actions/pos-actions";
import { PosWorkspace, createPosErrorViewModel } from "../presentation/pos";
import { loadPosWorkspaceViewModel } from "../server/pos-query";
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

export default async function PosPage({
  searchParams,
}: {
  readonly searchParams: Promise<PageSearchParams>;
}) {
  const params = await searchParams;
  const parsed = parseCatalogSelection(params);
  if (!parsed.ok) {
    return <PosWorkspace viewModel={createPosErrorViewModel("A valid Business and Location selection is required. The server will verify both against your active membership.")} />;
  }

  try {
    const supabase = await createRequestSupabaseClient();
    const auth = await supabase.auth.getUser();
    if (auth.error || !auth.data.user) {
      return <PosWorkspace viewModel={createPosErrorViewModel("Sign in with an active Business membership to use Physical Store POS.")} />;
    }
    const viewModel = await loadPosWorkspaceViewModel({
      supabase,
      selection: parsed.selection,
      actorDisplayName: displayName(auth.data.user),
    });
    return (
      <PosWorkspace
        viewModel={viewModel}
        actions={{ completePhysicalSale: completePhysicalSaleAction.bind(null, parsed.selection) }}
      />
    );
  } catch {
    return <PosWorkspace viewModel={createPosErrorViewModel("POS data could not be loaded. No business data was changed.")} />;
  }
}
