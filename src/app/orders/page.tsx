import { OrdersWorkspace, createOrdersErrorViewModel } from "../presentation/orders";
import { parseOrdersQuery, loadOrdersWorkspaceViewModel } from "../server/orders-query";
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

export default async function OrdersPage({
  searchParams,
}: {
  readonly searchParams: Promise<PageSearchParams>;
}) {
  const params = await searchParams;
  const selection = parseCatalogSelection(params);
  if (!selection.ok) return <OrdersWorkspace viewModel={createOrdersErrorViewModel("A valid Business and Location selection is required. The server will verify both against your active membership.")} />;
  const query = parseOrdersQuery(params);
  if (!query.ok) return <OrdersWorkspace viewModel={createOrdersErrorViewModel("One or more Order filters are invalid. Review the selection and try again.")} />;
  try {
    const supabase = await createRequestSupabaseClient();
    const auth = await supabase.auth.getUser();
    if (auth.error || !auth.data.user) return <OrdersWorkspace viewModel={createOrdersErrorViewModel("Sign in with an active Business membership to view Orders.")} />;
    const viewModel = await loadOrdersWorkspaceViewModel({
      supabase,
      selection: selection.selection,
      actorDisplayName: displayName(auth.data.user),
      request: query.request,
      filters: query.filters,
    });
    return <OrdersWorkspace viewModel={viewModel} />;
  } catch {
    return <OrdersWorkspace viewModel={createOrdersErrorViewModel("Orders could not be loaded. No business data was changed.")} />;
  }
}
