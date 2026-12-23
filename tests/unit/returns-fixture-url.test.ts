import { describe, expect, it } from "vitest";

import { LOCAL_DATABASE_URL } from "../../src/shared/infrastructure/database/client";
import {
  buildLoopbackRuntimeDatabaseUrl,
  parseLoopbackDatabaseUrl,
} from "../integration/fixtures/returns-fixture";

describe("ReturnsFixture loopback database URL resolution", () => {
  it("preserves the default port 54322 loopback URL for integration tests", () => {
    const parsed = parseLoopbackDatabaseUrl(LOCAL_DATABASE_URL);
    const runtime = new URL(buildLoopbackRuntimeDatabaseUrl(parsed, "returns_runtime_test", "secret"));

    expect(parsed.hostname).toBe("127.0.0.1");
    expect(parsed.port).toBe("54322");
    expect(runtime.hostname).toBe("127.0.0.1");
    expect(runtime.port).toBe("54322");
    expect(runtime.username).toBe("returns_runtime_test");
    expect(runtime.password).toBe("secret");
    expect(runtime.pathname).toBe("/postgres");
  });

  it("targets an isolated E2E loopback port such as 55322 consistently for admin and runtime roles", () => {
    const parsed = parseLoopbackDatabaseUrl("postgresql://postgres:postgres@127.0.0.1:55322/postgres");
    const runtime = new URL(buildLoopbackRuntimeDatabaseUrl(parsed, "returns_runtime_e2e", "pw"));

    expect(parsed.port).toBe("55322");
    expect(runtime.hostname).toBe("127.0.0.1");
    expect(runtime.port).toBe("55322");
    expect(runtime.username).toBe("returns_runtime_e2e");
    expect(runtime.password).toBe("pw");
  });

  it("rejects non-loopback hosts and non-PostgreSQL schemes", () => {
    expect(() => parseLoopbackDatabaseUrl("postgresql://postgres:postgres@db.example.com:5432/postgres")).toThrow(
      "non-loopback",
    );
    expect(() => parseLoopbackDatabaseUrl("http://127.0.0.1:55322/postgres")).toThrow("PostgreSQL loopback");
  });
});
