import { describe, expect, it } from "vitest";

import { getBrowserConfig } from "../../src/shared/config/env";

function restoreEnvVar(
  name: "NEXT_PUBLIC_SUPABASE_URL" | "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  value: string | undefined,
): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("environment configuration", () => {
  it("fails safely when browser configuration is missing", () => {
    const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const originalKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

    try {
      expect(() => getBrowserConfig()).toThrow("NEXT_PUBLIC_SUPABASE_URL");
    } finally {
      restoreEnvVar("NEXT_PUBLIC_SUPABASE_URL", originalUrl);
      restoreEnvVar("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", originalKey);
    }
  });
});
