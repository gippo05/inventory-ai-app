import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
});
