import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { collectArchitectureViolations } from "../../scripts/check-architecture";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "inventory-architecture-"));
  temporaryRoots.push(root);
  return root;
};

const writeSource = (root: string, relativePath: string, contents: string): void => {
  const target = join(root, "src", relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
};

const messages = (root: string): string[] => collectArchitectureViolations(root).map((violation) => violation.message);

describe("domain and layer negative controls", () => {
  it("flags domain code importing a persistence package (NC-2)", () => {
    const root = makeRoot();
    writeSource(root, "modules/sales/domain/rule.ts", 'import { eq } from "drizzle-orm";\nvoid eq;\n');
    expect(messages(root)).toContain("domain code imports a framework, provider, or persistence dependency");
  });

  it("flags inline import-type escaping to module internals (NC-8)", () => {
    const root = makeRoot();
    writeSource(root, "modules/sales/application/queries/return-queries.ts", "export type RefundSummary = { id: string };\n");
    writeSource(root, "app/presentation/orders/view.ts", 'type Summary = import("../../../modules/sales/application/queries/return-queries").RefundSummary;\ntype Kept = Summary;\n');
    expect(messages(root)).toContain("module consumers must use the public index.ts surface: ../../../modules/sales/application/queries/return-queries");
  });

  it("flags cross-module dynamic imports (NC-9)", () => {
    const root = makeRoot();
    writeSource(root, "modules/inventory/domain/pos.ts", "export const pos = true;\n");
    writeSource(root, "app/server/order.ts", 'const loadPos = () => import("../../modules/inventory/domain/pos");\nvoid loadPos;\n');
    expect(messages(root)).toContain("module consumers must use the public index.ts surface: ../../modules/inventory/domain/pos");
  });

  it("flags domain code depending on application layer (NC-11)", () => {
    const root = makeRoot();
    writeSource(root, "modules/sales/application/cmd.ts", "export const cmd = true;\n");
    writeSource(root, "modules/sales/domain/rule.ts", 'import { cmd } from "../application/cmd";\nvoid cmd;\n');
    expect(messages(root)).toContain("domain code depends on an outer-layer implementation: ../application/cmd");
  });
});

describe("module boundary negative controls", () => {
  it("flags module-level cycles through internal files and public barrels (NC-10)", () => {
    const root = makeRoot();
    writeSource(root, "modules/catalog/index.ts", 'export { a } from "./application/a";\n');
    writeSource(root, "modules/catalog/application/a.ts", 'import { b } from "../../inventory";\nexport const a = () => b;\n');
    writeSource(root, "modules/inventory/index.ts", 'export { b } from "./application/b";\n');
    writeSource(root, "modules/inventory/application/b.ts", 'import { a } from "../../catalog";\nexport const b = () => a;\n');
    expect(messages(root)).toContain("circular module dependency: src/modules/catalog/index.ts -> src/modules/inventory/index.ts -> src/modules/catalog/index.ts");
  });

  it("flags catalog application code importing storage-provider SDKs (NC-14)", () => {
    const root = makeRoot();
    writeSource(root, "modules/catalog/application/upload.ts", 'import "cloudflare-r2";\n');
    expect(messages(root)).toContain("Catalog application code must keep storage-provider SDKs in Infrastructure");
  });

  it("flags application code depending on concrete infrastructure (NC-12)", () => {
    const root = makeRoot();
    writeSource(root, "modules/sales/infrastructure/repo.ts", "export const repo = true;\n");
    writeSource(root, "shared/infrastructure/database/client.ts", "export const client = true;\n");
    writeSource(root, "modules/sales/application/use-case.ts", 'import { repo } from "../infrastructure/repo";\nimport { client } from "../../../shared/infrastructure/database/client";\nvoid repo; void client;\n');
    const expected = messages(root);
    expect(expected).toContain("application code depends on concrete infrastructure: ../infrastructure/repo");
    expect(expected).toContain("application code depends on concrete infrastructure: ../../../shared/infrastructure/database/client");
  });

  it("flags shared code importing a business module (NC-13)", () => {
    const root = makeRoot();
    writeSource(root, "modules/sales/index.ts", "export const sales = true;\n");
    writeSource(root, "shared/support/policy.ts", 'import { sales } from "../../modules/sales";\nvoid sales;\n');
    expect(messages(root)).toContain("shared code imports a business module");
  });

  it("flags module public surface importing shared database infrastructure (AEL-NC-6)", () => {
    const root = makeRoot();
    writeSource(root, "shared/infrastructure/database/client.ts", "export const client = true;\n");
    writeSource(root, "modules/organization/index.ts", 'export { client } from "../../shared/infrastructure/database/client";\n');
    expect(messages(root)).toContain("module public surface must not import shared database infrastructure directly: ../../shared/infrastructure/database/client");
  });
});
