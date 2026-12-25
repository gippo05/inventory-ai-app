import { describe, expect, it } from "vitest";

import { safeNextPath } from "../../src/app/login/safe-next-path";

describe("safeNextPath", () => {
  it("keeps a normalized internal workspace path", () => {
    expect(safeNextPath("/catalog/../?businessId=abc&locationId=def#items"))
      .toBe("/?businessId=abc&locationId=def#items");
  });

  it.each([
    "https://evil.example/",
    "//evil.example/",
    "/\\evil.example/",
    "/%5Cevil.example/",
    "/%255Cevil.example/",
    "/%2F%2Fevil.example/",
    "/%2e%2e//evil.example",
    "/safe/%2e%2e//evil.example",
    "/.%2e//evil.example",
    "/safe\u0000path",
    "/safe%0apath",
  ])("rejects external or ambiguous redirect value %s", (candidate) => {
    expect(safeNextPath(candidate)).toBe("/");
  });

  it("uses only the first scalar value and rejects malformed escapes", () => {
    expect(safeNextPath(["/first", "/second"])).toBe("/first");
    expect(safeNextPath("/%zz")).toBe("/");
    const missingNext: string | string[] | undefined = undefined;
    expect(safeNextPath(missingNext)).toBe("/");
  });
});
