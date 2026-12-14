export function postgresErrorCode(error: unknown): string | undefined {
  const visited = new Set<object>();
  let current: unknown = error;

  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if ("code" in current && typeof current.code === "string") return current.code;
    current = "cause" in current ? current.cause : undefined;
  }

  return undefined;
}

export function isPostgresError(error: unknown): boolean {
  const code = postgresErrorCode(error);
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}
