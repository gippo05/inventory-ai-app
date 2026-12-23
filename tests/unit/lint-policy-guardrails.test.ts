import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const oxlint = resolve(process.cwd(), "node_modules/.bin/oxlint");
const sanctionedFiles = [
  "src/app/layout.tsx",
  "src/app/server/catalog-selection.ts",
  "src/app/server/orders-query.ts",
  "src/app/server/pos-query.ts",
  "src/app/server/returns-query.ts",
  "src/app/server/supabase.ts",
  "src/app/server/wholesale-query.ts",
  "src/modules/ai-insights/index.ts",
  "src/modules/intelligence/index.ts",
];

let workspace: string | undefined;

function lint(args: string[], cwd: string) {
  const result = spawnSync(oxlint, args, { cwd, encoding: "utf8" });
  return { status: result.status ?? 1, output: result.stdout ?? "" };
}

function createWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "lint-policy-guardrails-"));
  cpSync(resolve(".oxlintrc.json"), join(dir, ".oxlintrc.json"));
  symlinkSync(resolve(".loki"), join(dir, ".loki"));
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
  return dir;
}

afterEach(() => {
  if (workspace !== undefined) {
    rmSync(workspace, { recursive: true, force: true });
    workspace = undefined;
  }
});

describe("lint policy guardrails", () => {
  it("accepts sanctioned side-effect imports and placeholder barrels", () => {
    const run = lint(["-c", ".oxlintrc.json", "--format", "unix", ...sanctionedFiles], process.cwd());
    expect(run.status).toBe(0);
  });

  it("blocks unauthorized side-effect imports in the app layout", () => {
    const dir = createWorkspace();
    workspace = dir;
    mkdirSync(join(dir, "src/app"), { recursive: true });
    writeFileSync(join(dir, "src/app/layout.tsx"), 'import "./unauthorized.css";\n');
    const run = lint(["-c", ".oxlintrc.json", "--format", "unix", "src/app/layout.tsx"], dir);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("import(no-unassigned-import)");
  });

  it("blocks unauthorized side-effect imports in server modules", () => {
    const dir = createWorkspace();
    workspace = dir;
    mkdirSync(join(dir, "src/app/server"), { recursive: true });
    writeFileSync(join(dir, "src/app/server/supabase.ts"), 'import "./unauthorized-side-effect";\n');
    const run = lint(["-c", ".oxlintrc.json", "--format", "unix", "src/app/server/supabase.ts"], dir);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("import(no-unassigned-import)");
  });

  it("keeps server-only imports outside the app server directory blocked", () => {
    const dir = createWorkspace();
    workspace = dir;
    mkdirSync(join(dir, "src/modules/sales"), { recursive: true });
    writeFileSync(join(dir, "src/modules/sales/index.ts"), 'import "server-only";\n');
    const run = lint(["-c", ".oxlintrc.json", "--format", "unix", "src/modules/sales/index.ts"], dir);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("import(no-unassigned-import)");
  });

  it("keeps empty placeholder exports outside frozen barrels blocked", () => {
    const dir = createWorkspace();
    workspace = dir;
    mkdirSync(join(dir, "src/modules/sales"), { recursive: true });
    writeFileSync(join(dir, "src/modules/sales/index.ts"), "export {};\n");
    const run = lint(["-c", ".oxlintrc.json", "--format", "unix", "src/modules/sales/index.ts"], dir);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("unicorn(require-module-specifiers)");
  });
});
