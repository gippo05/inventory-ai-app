import { loadReturns } from "../server/returns-query";
import { ReturnsWorkspace, ReturnsUnavailable } from "../presentation/returns/returns-workspace";
import { returnErrorMessage } from "../presentation/returns/returns-presentation";
export const dynamic = "force-dynamic";
export default async function ReturnsPage({ searchParams }: { readonly searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  try { const loaded = await loadReturns(query); return <ReturnsWorkspace {...loaded} state={typeof query.state === "string" ? query.state : "ALL"} search={typeof query.search === "string" ? query.search : ""} />; }
  catch (error) { return <ReturnsUnavailable message={returnErrorMessage(error && typeof error === "object" && "code" in error ? String(error.code) : "NOT_AUTHORIZED")} />; }
}
