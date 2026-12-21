const INTERNAL_ORIGIN = "https://inventory.invalid";

function containsUnsafePathCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 92 || code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasUnsafeDecodedForm(value: string): boolean {
  let current = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (containsUnsafePathCharacter(current) || current.startsWith("//")) return true;
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) return false;
      current = decoded;
    } catch {
      return true;
    }
  }
  return containsUnsafePathCharacter(current) || current.startsWith("//");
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
