export type AppEnvironment = "local" | "staging" | "production";

const appEnvironmentValues: readonly AppEnvironment[] = ["local", "staging", "production"];

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function getAppEnvironment(): AppEnvironment {
  const value = process.env.APP_ENV ?? "local";
  const parsed = appEnvironmentValues.find((candidate) => candidate === value);
  if (!parsed) {
    throw new Error(`APP_ENV must be one of: ${appEnvironmentValues.join(", ")}`);
  }
  return parsed;
}

export function getBrowserConfig() {
  return {
    supabaseUrl: required("NEXT_PUBLIC_SUPABASE_URL"),
    supabasePublishableKey: required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
  } as const;
}

/** Server-side Supabase Auth verification requires only the publishable key.
 * Privileged service credentials are deliberately excluded from request auth. */
export function getServerAuthConfig() {
  return {
    supabaseUrl: required("SUPABASE_URL"),
    supabasePublishableKey: required("SUPABASE_PUBLISHABLE_KEY"),
  } as const;
}

export function getServerConfig() {
  const environment = getAppEnvironment();
  const config = {
    environment,
    appDatabaseUrl: required("APP_DATABASE_URL"),
    databaseUrl: required("DATABASE_URL"),
    supabaseUrl: required("SUPABASE_URL"),
    supabasePublishableKey: required("SUPABASE_PUBLISHABLE_KEY"),
    supabaseSecretKey: required("SUPABASE_SECRET_KEY"),
  } as const;

  if (environment === "production" && config.supabaseSecretKey.includes("replace-with")) {
    throw new Error("Production configuration cannot use a placeholder secret key");
  }

  return config;
}
