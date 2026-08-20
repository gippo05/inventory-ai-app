import { describe, expect, it } from "vitest";

import { err, ok } from "../../src/shared/primitives/result";

describe("Result primitive", () => {
  it("represents successful and failed outcomes without throwing", () => {
    expect(ok("ready")).toEqual({ ok: true, value: "ready" });
    expect(err("not-ready")).toEqual({ ok: false, error: "not-ready" });
  });
});
