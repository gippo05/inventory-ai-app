const INTERNAL_ORIGIN = "https://inventory.invalid";
const UNSAFE_PATH_CHARACTER = /[\\\u0000-\u001f\u007f]/;

function hasUnsafeDecodedForm(value: string): boolean {
  let current = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (UNSAFE_PATH_CHARACTER.test(current) || current.startsWith("//")) return true;
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) return false;
      current = decoded;
    } catch {
      return true;
    }
  }
  return UNSAFE_PATH_CHARACTER.test(current) || current.startsWith("//");
}

export function safeNextPath(value: string | string[] | undefined): string {
  const candidate = Array.isArray(value) ? value[0] : value;
  if (!candidate || hasUnsafeDecodedForm(candidate)) return "/";
  try {
    const parsed = new URL(candidate, INTERNAL_ORIGIN);
    if (parsed.origin !== INTERNAL_ORIGIN || !parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) return "/";
    const serialized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (hasUnsafeDecodedForm(serialized)) return "/";
    const final = new URL(serialized, INTERNAL_ORIGIN);
    if (final.origin !== INTERNAL_ORIGIN || final.pathname.startsWith("//")) return "/";
    return serialized;
  } catch {
    return "/";
  }
}
