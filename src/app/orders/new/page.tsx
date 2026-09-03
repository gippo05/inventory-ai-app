import {
  createWholesaleOrderAction,
} from "../../actions/orders-actions";
import {
  WholesaleWorkspace,
  createWholesaleErrorViewModel,
} from "../../presentation/orders";
import { loadWholesaleWorkspaceViewModel } from "../../server/wholesale-query";
import { parseCatalogSelection } from "../../server/catalog-selection";
import { createRequestSupabaseClient } from "../../server/supabase";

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

export default async function NewWholesaleOrderPage({
  searchParams,
}: {
  readonly searchParams: Promise<PageSearchParams>;
}) {
  const params = await searchParams;
  const selection = parseCatalogSelection(params);
  if (!selection.ok) return <WholesaleWorkspace viewModel={createWholesaleErrorViewModel("A valid Business and Location selection is required. The server will verify both against your active membership.")} />;
  try {
    const supabase = await createRequestSupabaseClient();
    const auth = await supabase.auth.getUser();
    if (auth.error || !auth.data.user) return <WholesaleWorkspace viewModel={createWholesaleErrorViewModel("Sign in with an active Business membership to create a Wholesale Order.")} />;
    const viewModel = await loadWholesaleWorkspaceViewModel({ supabase, selection: selection.selection, actorDisplayName: displayName(auth.data.user) });
    return <WholesaleWorkspace viewModel={viewModel} actions={{ createWholesaleOrder: createWholesaleOrderAction.bind(null, selection.selection) }} />;
  } catch {
    return <WholesaleWorkspace viewModel={createWholesaleErrorViewModel("Wholesale data could not be loaded. No business data was changed.")} />;
  }
}
