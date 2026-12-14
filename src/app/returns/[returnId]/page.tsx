import { loadReturns } from "../../server/returns-query";
import { ReturnsWorkspace, ReturnsUnavailable } from "../../presentation/returns/returns-workspace";
import { returnErrorMessage } from "../../presentation/returns/returns-presentation";
export const dynamic = "force-dynamic";
export default async function ReturnDetailPage({ params, searchParams }: { readonly params: Promise<{ readonly returnId: string }>; readonly searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [route, query] = await Promise.all([params, searchParams]);
  try { const loaded = await loadReturns(query, route.returnId); return <ReturnsWorkspace {...loaded} />; }
  catch (error) { return <ReturnsUnavailable message={returnErrorMessage(error && typeof error === "object" && "code" in error ? String(error.code) : "NOT_AUTHORIZED")} />; }
}
