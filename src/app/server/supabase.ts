import "server-only";

import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { getServerAuthConfig } from "../../shared/config/env";

export async function createRequestSupabaseClient() {
  const cookieStore = await cookies();
  const config = getServerAuthConfig();

  return createServerClient(config.supabaseUrl, config.supabasePublishableKey, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (values) => {
        try {
          for (const value of values) cookieStore.set(value.name, value.value, value.options);
        } catch {
          // Server Components cannot always write refreshed cookies. Server
          // Actions can, and Supabase middleware can be added when routing
          // requires proactive refresh. Verification still uses getUser().
        }
      },
    },
  });
}
