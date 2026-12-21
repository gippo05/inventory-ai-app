import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import ts from "typescript";

const sourceExtensions = new Set([".ts", ".tsx"]);
const moduleNames = ["organization", "catalog", "inventory", "sales", "intelligence", "ai-insights"] as const;
const forbiddenDirectories = ["src/services", "src/repositories", "src/models"];
const forbiddenDomainPackages = ["react", "next", "drizzle-orm", "@supabase", "supabase", "cloudflare", "express", "fastify", "hono"];
const domainWebSymbols = /\b(?:Request|Response|NextRequest|NextResponse)\b/u;
const modulePublicEntryPattern = /(?:^|\/)src(?:\/)?modules(?:\/)[^/]+(?:\/)index\.tsx?$/u;
const marketplaceMutationForbidden = /updateMarketplaceStock|updateMarketplacePrice|updateListing|deleteListing|cancelMarketplaceOrder|acceptMarketplaceOrder/iu;
const presentationReservationInvocationForbidden = /(?:new\s+(?:ReserveStock|ReserveBundleStock|ReleaseStock|ConsumeStock)|(?:reserveStock|reserveBundleStock|releaseStock|consumeStock)\.execute\s*\()/iu;
const presentationFulfillmentInvocationForbidden = /(?:new\s+(?:TransactionBoundInventoryCommerceWriterFactory|InventoryCommerceWriter)|(?:commerceWriterFactory|fulfillAvailable)\s*\.?(?:forTransaction\s*\([^)]*\)\s*\.\s*)?fulfillAvailable\s*\()/iu;

export interface ArchitectureViolation {
  file: string;
  message: string;
}

interface ViolationSource {
  readonly normalizedFile: string;
}

interface FileContext extends ViolationSource {
  readonly contents: string;
  readonly specifiers: string[];
}

interface ModuleSpecifierTarget {
  readonly moduleName: string;
  readonly internal: boolean;
}

interface ImportContext extends ViolationSource {
  readonly specifier: string;
  readonly resolvedTargetPath: string;
  readonly ownerModule: string | undefined;
  readonly specifierModule: ModuleSpecifierTarget | undefined;
  readonly resolvedTargetModule: string | undefined;
}

interface PredicateRule<TContext> {
  readonly appliesTo: (context: TContext) => boolean;
  readonly message: (context: TContext) => string;
}

interface ResolvedTarget {
  readonly resolvedPath: string | undefined;
  readonly resolvedModule: string | undefined;
  readonly normalizedTargetPath: string;
}

interface DependencyGraphs {
  readonly fileGraph: Map<string, Set<string>>;
  readonly moduleGraph: Map<string, Set<string>>;
}

const isDomainFile = (normalizedFile: string): boolean => normalizedFile.includes("/domain/");
const isApplicationFile = (normalizedFile: string): boolean => normalizedFile.startsWith("src/modules/") && normalizedFile.includes("/application/");
const isSharedDatabasePath = (resolvedTargetPath: string): boolean => resolvedTargetPath.startsWith("src/shared/infrastructure/database/");
const isSharedDatabasePostgresError = (resolvedTargetPath: string): boolean => isSharedDatabasePath(resolvedTargetPath) && resolvedTargetPath.endsWith("/postgres-error.ts");
const touchesInfrastructure = (resolvedTargetPath: string): boolean => resolvedTargetPath.includes("/infrastructure/");
const touchesSharedDatabase = (resolvedTargetPath: string): boolean => isSharedDatabasePath(resolvedTargetPath);
const isPublicModuleEntry = (normalizedFile: string): boolean => modulePublicEntryPattern.test(normalizedFile);
const isForbiddenDomainPackage = (specifier: string): boolean => forbiddenDomainPackages.some((name) => specifier === name || specifier.startsWith(`${name}/`));
const isCatalogStorageSdk = (specifier: string): boolean => specifier.startsWith("@aws-sdk/") || specifier.toLowerCase().includes("cloudflare");
const isModuleInternalTarget = (resolvedTargetPath: string): boolean => !resolvedTargetPath.endsWith("/index.ts") && !resolvedTargetPath.endsWith("/index.tsx");

const CONTENT_RULES: readonly PredicateRule<FileContext>[] = [
  {
    appliesTo: (context: FileContext): boolean => isDomainFile(context.normalizedFile) && (context.specifiers.some(isForbiddenDomainPackage) || domainWebSymbols.test(context.contents)),
    message: (): string => "domain code imports a framework, provider, or persistence dependency",
  },
  {
    appliesTo: (context: FileContext): boolean => context.normalizedFile.startsWith("src/modules/catalog/application/") && context.specifiers.some(isCatalogStorageSdk),
    message: (): string => "Catalog application code must keep storage-provider SDKs in Infrastructure",
  },
  {
    appliesTo: (context: FileContext): boolean => context.normalizedFile.startsWith("src/modules/ai-insights/") && marketplaceMutationForbidden.test(context.contents),
    message: (): string => "AI Insights exposes a mutation capability",
  },
  {
    appliesTo: (context: FileContext): boolean => context.normalizedFile.startsWith("src/app/") && presentationReservationInvocationForbidden.test(context.contents),
    message: (): string => "presentation code must not directly invoke Inventory reservation capabilities; use an approved server-side workflow",
  },
  {
    appliesTo: (context: FileContext): boolean => context.normalizedFile.startsWith("src/app/") && presentationFulfillmentInvocationForbidden.test(context.contents),
    message: (): string => "presentation code must not directly invoke transaction-bound Inventory fulfillment; use an approved server-side workflow",
  },
  {
    appliesTo: (context: FileContext): boolean => context.normalizedFile.startsWith("src/modules/sales/infrastructure/marketplace/") && marketplaceMutationForbidden.test(context.contents),
    message: (): string => "marketplace provider code exposes a marketplace mutation capability",
  },
];

const BOUNDARY_RULES: readonly PredicateRule<ImportContext>[] = [
  {
    appliesTo: (context: ImportContext): boolean => context.ownerModule !== undefined && context.specifierModule !== undefined && context.ownerModule !== context.specifierModule.moduleName && context.specifierModule.internal,
    message: (context: ImportContext): string => `cross-module import must use the public index.ts surface: ${context.specifier}`,
  },
  {
    appliesTo: (context: ImportContext): boolean => context.resolvedTargetModule !== undefined && (context.ownerModule === undefined || context.resolvedTargetModule !== context.ownerModule) && isModuleInternalTarget(context.resolvedTargetPath),
    message: (context: ImportContext): string => `module consumers must use the public index.ts surface: ${context.specifier}`,
  },
];

const LAYER_RULES: readonly PredicateRule<ImportContext>[] = [
  {
    appliesTo: (context: ImportContext): boolean => context.normalizedFile.startsWith("src/shared/") && (context.specifier.includes("@/modules/") || context.resolvedTargetPath.startsWith("src/modules/")),
    message: (): string => "shared code imports a business module",
  },
  {
    appliesTo: (context: ImportContext): boolean => context.normalizedFile.startsWith("src/app/") && touchesSharedDatabase(context.resolvedTargetPath),
    message: (): string => "app code must not import shared database infrastructure directly",
  },
  {
    appliesTo: (context: ImportContext): boolean => isDomainFile(context.normalizedFile) && (touchesInfrastructure(context.resolvedTargetPath) || context.resolvedTargetPath.startsWith("src/app/") || context.resolvedTargetPath.includes("/application/")),
    message: (context: ImportContext): string => `domain code depends on an outer-layer implementation: ${context.specifier}`,
  },
  {
    appliesTo: (context: ImportContext): boolean => isApplicationFile(context.normalizedFile) && touchesInfrastructure(context.resolvedTargetPath) && !isSharedDatabasePostgresError(context.resolvedTargetPath),
    message: (context: ImportContext): string => `application code depends on concrete infrastructure: ${context.specifier}`,
  },
  {
    appliesTo: (context: ImportContext): boolean => isPublicModuleEntry(context.normalizedFile) && touchesSharedDatabase(context.resolvedTargetPath),
    message: (context: ImportContext): string => `module public surface must not import shared database infrastructure directly: ${context.specifier}`,
  },
];

function walk(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filePath = join(directory, entry.name);
    return entry.isDirectory() ? walk(filePath) : sourceExtensions.has(extname(entry.name)) ? [filePath] : [];
  });
}

function moduleForPath(filePath: string): string | undefined {
  const match = filePath.match(/[\\/]src[\\/]modules[\\/]([^\\/]+)/u);
  return match?.[1];
}

function modulePathFromSpecifier(specifier: string): ModuleSpecifierTarget | undefined {
  const match = specifier.match(/(?:@\/modules|\.\.\/modules|\.\/modules)[\\/]([^\\/]+)(?:[\\/]([^\\/]+))?/u);
  if (!match) return undefined;
  return { moduleName: match[1], internal: Boolean(match[2]) && match[2] !== "index" };
}

function resolveImport(sourceFile: string, specifier: string, root: string): string | undefined {
  if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return undefined;
  const base = specifier.startsWith("@/") ? join(root, "src", specifier.slice(2)) : resolve(sourceFile, "..", specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

function normalizePath(root: string, filePath: string): string {
  return relative(root, filePath).replaceAll("\\", "/");
}

function callSpecifier(node: ts.CallExpression): string | undefined {
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
  const [first] = node.arguments;
  if ((isDynamicImport || isRequire) && first && ts.isStringLiteral(first)) return first.text;
  return undefined;
}

function extractSpecifiers(filePath: string): string[] {
  const sourceFile = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text);
    if (ts.isImportTypeNode(node)) {
      ts.forEachChild(node.argument, (child) => {
        if (ts.isStringLiteral(child)) specifiers.push(child.text);
      });
    }
    if (ts.isCallExpression(node)) {
      const specifier = callSpecifier(node);
      if (specifier) specifiers.push(specifier);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return [...new Set(specifiers)];
}

function violationsFor<TContext extends ViolationSource>(rules: readonly PredicateRule<TContext>[], context: TContext): ArchitectureViolation[] {
  return rules.flatMap((rule): ArchitectureViolation[] => (rule.appliesTo(context) ? [{ file: context.normalizedFile, message: rule.message(context) }] : []));
}

function resolveSpecifierTarget(file: string, specifier: string, root: string): ResolvedTarget {
  const resolvedPath = resolveImport(file, specifier, root);
  return {
    resolvedPath,
    resolvedModule: resolvedPath === undefined ? undefined : moduleForPath(resolvedPath),
    normalizedTargetPath: resolvedPath === undefined ? "" : normalizePath(root, resolvedPath),
  };
}

function addEdge(graph: Map<string, Set<string>>, from: string, to: string): void {
  const targets = graph.get(from) ?? new Set<string>();
  targets.add(to);
  graph.set(from, targets);
}

function recordDependency(graphs: DependencyGraphs, file: string, ownerModule: string | undefined, target: ResolvedTarget): void {
  if (target.resolvedPath !== undefined) addEdge(graphs.fileGraph, file, target.resolvedPath);
  if (ownerModule !== undefined && target.resolvedModule !== undefined && target.resolvedModule !== ownerModule) addEdge(graphs.moduleGraph, ownerModule, target.resolvedModule);
}

function importViolationsFor(file: string, normalizedFile: string, specifier: string, root: string, graphs: DependencyGraphs): ArchitectureViolation[] {
  const ownerModule = moduleForPath(file);
  const target = resolveSpecifierTarget(file, specifier, root);
  recordDependency(graphs, file, ownerModule, target);
  const context: ImportContext = {
    normalizedFile,
    specifier,
    resolvedTargetPath: target.normalizedTargetPath,
    ownerModule,
    specifierModule: modulePathFromSpecifier(specifier),
    resolvedTargetModule: target.resolvedModule,
  };
  return violationsFor(BOUNDARY_RULES, context).concat(violationsFor(LAYER_RULES, context));
}

function forbiddenDirectoryViolations(root: string): ArchitectureViolation[] {
  return forbiddenDirectories.flatMap((directory): ArchitectureViolation[] => (existsSync(join(root, directory)) ? [{ file: directory, message: "global business-spanning directory is not allowed" }] : []));
}

function findCycleMessages(nodes: Iterable<string>, adjacency: Map<string, Set<string>>, label: (node: string) => string): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (node: string, path: string[]): void => {
    if (visiting.has(node)) {
      const cycle = [...path.slice(path.indexOf(node)), node];
      violations.push({ file: label(node), message: `circular module dependency: ${cycle.map((item) => label(item)).join(" -> ")}` });
      return;
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dependency of adjacency.get(node) ?? []) visit(dependency, [...path, node]);
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of nodes) visit(node, []);
  return violations;
}

function fileViolationGroups(file: string, root: string, graphs: DependencyGraphs): ArchitectureViolation[] {
  const normalizedFile = normalizePath(root, file);
  const specifiers = extractSpecifiers(file);
  const fileContext: FileContext = { normalizedFile, contents: readFileSync(file, "utf8"), specifiers };
  return violationsFor(CONTENT_RULES, fileContext).concat(specifiers.flatMap((specifier) => importViolationsFor(file, normalizedFile, specifier, root, graphs)));
}

export function collectArchitectureViolations(root = process.cwd()): ArchitectureViolation[] {
  const graphs: DependencyGraphs = { fileGraph: new Map(), moduleGraph: new Map() };
  const sourceViolations = walk(join(root, "src")).flatMap((file) => fileViolationGroups(file, root, graphs));
  return [
    ...sourceViolations,
    ...forbiddenDirectoryViolations(root),
    ...findCycleMessages(graphs.fileGraph.keys(), graphs.fileGraph, (node) => normalizePath(root, node)),
    ...findCycleMessages(graphs.moduleGraph.keys(), graphs.moduleGraph, (node) => `src/modules/${node}/index.ts`),
  ];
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
