import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { collectArchitectureViolations } from "../../scripts/check-architecture";

describe("frozen architecture", () => {
  const temporaryRoots: string[] = [];

  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("has no forbidden imports or dependency-boundary violations", () => {
    expect(collectArchitectureViolations()).toEqual([]);
  });

  it("detects domain-to-infrastructure imports in a fixture", () => {
    const root = mkdtempSync(join(tmpdir(), "inventory-architecture-"));
    temporaryRoots.push(root);
    const domainDirectory = join(root, "src", "modules", "inventory", "domain");
    const infrastructureDirectory = join(root, "src", "modules", "inventory", "infrastructure");
    mkdirSync(domainDirectory, { recursive: true });
    mkdirSync(infrastructureDirectory, { recursive: true });
    writeFileSync(join(infrastructureDirectory, "adapter.ts"), "export const adapter = true;\n");
    writeFileSync(join(domainDirectory, "rule.ts"), 'import { adapter } from "../infrastructure/adapter";\nvoid adapter;\n');

    expect(collectArchitectureViolations(root).map((violation) => violation.message)).toContain(
      "domain code depends on an outer-layer implementation: ../infrastructure/adapter",
    );
  });

  it("detects cross-module internal imports in a fixture", () => {
    const root = mkdtempSync(join(tmpdir(), "inventory-architecture-"));
    temporaryRoots.push(root);
    const sourceDirectory = join(root, "src", "modules", "sales", "application");
    const targetDirectory = join(root, "src", "modules", "inventory", "domain");
    mkdirSync(sourceDirectory, { recursive: true });
    mkdirSync(targetDirectory, { recursive: true });
    writeFileSync(join(targetDirectory, "position.ts"), "export const position = true;\n");
    writeFileSync(join(sourceDirectory, "command.ts"), 'import { position } from "../../inventory/domain/position";\nvoid position;\n');

    expect(collectArchitectureViolations(root).map((violation) => violation.message)).toContain(
      "module consumers must use the public index.ts surface: ../../inventory/domain/position",
    );
  });

  it("detects app code importing shared database infrastructure directly", () => {
    const root = mkdtempSync(join(tmpdir(), "inventory-architecture-"));
    temporaryRoots.push(root);
    const routeDirectory = join(root, "src", "app", "api", "organization");
    const databaseDirectory = join(root, "src", "shared", "infrastructure", "database");
    mkdirSync(routeDirectory, { recursive: true });
    mkdirSync(databaseDirectory, { recursive: true });
    writeFileSync(join(databaseDirectory, "client.ts"), "export const client = true;\n");
    writeFileSync(join(routeDirectory, "route.ts"), 'import { client } from "../../../shared/infrastructure/database/client";\nvoid client;\n');

    expect(collectArchitectureViolations(root).map((violation) => violation.message)).toContain(
      "app code must not import shared database infrastructure directly",
    );
  });

  it("detects presentation code invoking transaction-bound fulfillment", () => {
    const root = mkdtempSync(join(tmpdir(), "inventory-architecture-"));
    temporaryRoots.push(root);
    const routeDirectory = join(root, "src", "app", "api", "sales");
    mkdirSync(routeDirectory, { recursive: true });
    writeFileSync(join(routeDirectory, "route.ts"), "await commerceWriterFactory.fulfillAvailable(command);\n");

    expect(collectArchitectureViolations(root).map((violation) => violation.message)).toContain(
      "presentation code must not directly invoke transaction-bound Inventory fulfillment; use an approved server-side workflow",
    );
  });

  it("keeps Catalog ProductId module-owned and provider SDKs out of Catalog application", () => {
    const identifiers = readFileSync(join(process.cwd(), "src", "shared", "primitives", "identifiers.ts"), "utf8");
    expect(identifiers).not.toMatch(/\bProductId\b/u);

    const root = mkdtempSync(join(tmpdir(), "inventory-architecture-"));
    temporaryRoots.push(root);
    const applicationDirectory = join(root, "src", "modules", "catalog", "application", "ports");
    mkdirSync(applicationDirectory, { recursive: true });
    writeFileSync(join(applicationDirectory, "storage.ts"), 'import { S3Client } from "@aws-sdk/client-s3";\nvoid S3Client;\n');

    expect(collectArchitectureViolations(root).map((violation) => violation.message)).toContain(
      "Catalog application code must keep storage-provider SDKs in Infrastructure",
    );
  });
});
