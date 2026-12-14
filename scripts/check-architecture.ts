import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const sourceExtensions = new Set([".ts", ".tsx"]);
const moduleNames = ["organization", "catalog", "inventory", "sales", "intelligence", "ai-insights"] as const;
const domainForbidden = /(?:^|\/)(?:react|next(?:\/|$)|drizzle-orm|@supabase|supabase|cloudflare|express|fastify|hono)(?:\/|$)|\b(?:Request|Response|NextRequest|NextResponse)\b/i;
const marketplaceMutationForbidden = /updateMarketplaceStock|updateMarketplacePrice|updateListing|deleteListing|cancelMarketplaceOrder|acceptMarketplaceOrder/i;
const presentationReservationInvocationForbidden = /(?:new\s+(?:ReserveStock|ReserveBundleStock|ReleaseStock|ConsumeStock)|(?:reserveStock|reserveBundleStock|releaseStock|consumeStock)\.execute\s*\()/;
const presentationFulfillmentInvocationForbidden = /(?:new\s+(?:TransactionBoundInventoryCommerceWriterFactory|InventoryCommerceWriter)|(?:commerceWriterFactory|fulfillAvailable)\s*\.?(?:forTransaction\s*\([^)]*\)\s*\.\s*)?fulfillAvailable\s*\()/i;
const importPattern = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;

export interface ArchitectureViolation {
  file: string;
  message: string;
}

function walk(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filePath = join(directory, entry.name);
    return entry.isDirectory() ? walk(filePath) : sourceExtensions.has(extname(entry.name)) ? [filePath] : [];
  });
}

function moduleForPath(filePath: string): string | undefined {
  const match = filePath.match(/[\\/]src[\\/]modules[\\/]([^\\/]+)/);
  return match?.[1];
}

function modulePathFromSpecifier(specifier: string): { moduleName: string; internal: boolean } | undefined {
  const match = specifier.match(/(?:@\/modules|\.\.\/modules|\.\/modules)[\\/]([^\\/]+)(?:[\\/]([^\\/]+))?/);
  if (!match) return undefined;
  return { moduleName: match[1], internal: Boolean(match[2]) && match[2] !== "index" };
}

function resolveImport(sourceFile: string, specifier: string, root: string): string | undefined {
  if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return undefined;
  const base = specifier.startsWith("@/") ? join(root, "src", specifier.slice(2)) : resolve(sourceFile, "..", specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

export function collectArchitectureViolations(root = process.cwd()): ArchitectureViolation[] {
  const srcRoot = join(root, "src");
  const files = walk(srcRoot);
  const violations: ArchitectureViolation[] = [];
  const graph = new Map<string, Set<string>>();

  for (const file of files) {
    const normalizedFile = relative(root, file).replaceAll("\\", "/");
    const contents = readFileSync(file, "utf8");
    const ownerModule = moduleForPath(file);
    const imports = [...contents.matchAll(importPattern)].map((match) => match[1]);
    graph.set(file, new Set());

    if (normalizedFile.includes("/domain/") && domainForbidden.test(contents)) {
      violations.push({ file: normalizedFile, message: "domain code imports a framework, provider, or persistence dependency" });
    }

    if (normalizedFile.startsWith("src/shared/") && imports.some((specifier) => specifier.includes("@/modules/"))) {
      violations.push({ file: normalizedFile, message: "shared code imports a business module" });
    }

    if (
      normalizedFile.startsWith("src/modules/catalog/application/")
      && imports.some((specifier) => specifier.startsWith("@aws-sdk/") || specifier.toLowerCase().includes("cloudflare"))
    ) {
      violations.push({ file: normalizedFile, message: "Catalog application code must keep storage-provider SDKs in Infrastructure" });
    }

    if (normalizedFile.startsWith("src/modules/ai-insights/") && marketplaceMutationForbidden.test(contents)) {
      violations.push({ file: normalizedFile, message: "AI Insights exposes a mutation capability" });
    }

    if (normalizedFile.startsWith("src/app/") && presentationReservationInvocationForbidden.test(contents)) {
      violations.push({ file: normalizedFile, message: "presentation code must not directly invoke Inventory reservation capabilities; use an approved server-side workflow" });
    }

    if (normalizedFile.startsWith("src/app/") && presentationFulfillmentInvocationForbidden.test(contents)) {
      violations.push({ file: normalizedFile, message: "presentation code must not directly invoke transaction-bound Inventory fulfillment; use an approved server-side workflow" });
    }

    if (normalizedFile.startsWith("src/modules/sales/infrastructure/marketplace/") && marketplaceMutationForbidden.test(contents)) {
      violations.push({ file: normalizedFile, message: "marketplace provider code exposes a marketplace mutation capability" });
    }

    for (const specifier of imports) {
      const targetModule = modulePathFromSpecifier(specifier);
      if (ownerModule && targetModule && ownerModule !== targetModule.moduleName && targetModule.internal) {
        violations.push({ file: normalizedFile, message: `cross-module import must use the public index.ts surface: ${specifier}` });
      }

      const resolvedTarget = resolveImport(file, specifier, root);
      const resolvedTargetModule = resolvedTarget ? moduleForPath(resolvedTarget) : undefined;
      const resolvedTargetPath = resolvedTarget ? relative(root, resolvedTarget).replaceAll("\\", "/") : "";
      if (normalizedFile.startsWith("src/app/") && resolvedTargetPath.startsWith("src/shared/infrastructure/database/")) {
        violations.push({ file: normalizedFile, message: "app code must not import shared database infrastructure directly" });
      }
      if (normalizedFile.includes("/domain/") && (resolvedTargetPath.includes("/infrastructure/") || resolvedTargetPath.startsWith("src/app/"))) {
        violations.push({ file: normalizedFile, message: `domain code depends on an outer-layer implementation: ${specifier}` });
      }
      if (resolvedTargetModule && (!ownerModule || resolvedTargetModule !== ownerModule) && !resolvedTargetPath.endsWith("/index.ts") && !resolvedTargetPath.endsWith("/index.tsx")) {
        violations.push({ file: normalizedFile, message: `module consumers must use the public index.ts surface: ${specifier}` });
      }
      if (resolvedTarget && resolvedTargetModule && ownerModule && resolvedTargetModule !== ownerModule) {
        graph.get(file)?.add(resolvedTarget);
      }
    }
  }

  for (const forbiddenDirectory of ["src/services", "src/repositories", "src/models"]) {
    if (existsSync(join(root, forbiddenDirectory))) {
      violations.push({ file: forbiddenDirectory, message: "global business-spanning directory is not allowed" });
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (file: string, path: string[]) => {
    if (visiting.has(file)) {
      violations.push({ file: relative(root, file).replaceAll("\\", "/"), message: `circular module dependency: ${[...path, file].map((item) => relative(root, item).replaceAll("\\", "/")).join(" -> ")}` });
      return;
    }
    if (visited.has(file)) return;
    visiting.add(file);
    for (const dependency of graph.get(file) ?? []) visit(dependency, [...path, file]);
    visiting.delete(file);
    visited.add(file);
  };
  for (const file of graph.keys()) visit(file, []);

  return violations;
}

if (process.argv[1]?.endsWith("check-architecture.ts")) {
  const violations = collectArchitectureViolations();
  if (violations.length > 0) {
    for (const violation of violations) console.error(`ARCHITECTURE VIOLATION: ${violation.file} - ${violation.message}`);
    process.exitCode = 1;
  } else {
    console.log(`Architecture checks passed for ${moduleNames.length} frozen business modules.`);
  }
}
