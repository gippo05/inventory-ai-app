import postgres from "postgres";

const POSTGRES_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/u;

function isPostgresErrorObject(value: unknown): value is postgres.PostgresError & { readonly code: string } {
  return (
    value instanceof postgres.PostgresError
    && typeof value.code === "string"
    && POSTGRES_SQLSTATE_PATTERN.test(value.code)
  );
}

/**
 * Extracts the PostgreSQL SQLSTATE code from a PostgresError or wrapped cause chain.
 */
export function postgresErrorCode(error: unknown): string | undefined {
  const visited = new Set<object>();
  let current: unknown = error;

  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (isPostgresErrorObject(current)) return current.code;
    current = "cause" in current ? current.cause : undefined;
  }

  return undefined;
}

/**
 * Returns true only when the error or its cause chain contains an actual PostgreSQL error.
 */
export function isPostgresError(error: unknown): boolean {
  return postgresErrorCode(error) !== undefined;
}
