import { LoginForm } from "./login-form";
import { safeNextPath } from "./safe-next-path";
import { getBrowserConfig } from "../../shared/config/env";

export default async function LoginPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const browserConfig = getBrowserConfig();
  return (
    <main className="login-page">
      <section className="login-panel" aria-labelledby="login-title">
        <p className="page-eyebrow">Commerce operations</p>
        <h1 id="login-title">Sign in</h1>
        <p>Use your verified Supabase account to access an authorized Business workspace.</p>
        <LoginForm
          nextPath={safeNextPath(params.next)}
          supabaseUrl={browserConfig.supabaseUrl}
          supabasePublishableKey={browserConfig.supabasePublishableKey}
        />
      </section>
    </main>
  );
}
