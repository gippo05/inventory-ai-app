import type { SupabaseClient } from "@supabase/supabase-js";

import type { AuthenticatedActorProvider } from "../application/execution-context";
import { asActorId, type ActorId } from "../../../shared/primitives/identifiers";

/** The adapter accepts only a request-bound Supabase client. Callers must
 * construct that client with the request's user session; this class has no
 * admin API, service-role key, or owner database connection. */
export type RequestBoundSupabaseClient = Pick<SupabaseClient, "auth">;

export class SupabaseAuthenticatedActorProvider implements AuthenticatedActorProvider {
  constructor(private readonly client: RequestBoundSupabaseClient) {}

  async getActorId(): Promise<ActorId | null> {
    try {
      const { data, error } = await this.client.auth.getUser();
      if (error || !data.user?.id) return null;
      return asActorId(data.user.id);
    } catch {
      return null;
    }
  }
}

export function createSupabaseAuthenticatedActorProvider(
  client: RequestBoundSupabaseClient,
): SupabaseAuthenticatedActorProvider {
  return new SupabaseAuthenticatedActorProvider(client);
}
