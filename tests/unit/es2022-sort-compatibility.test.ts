import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

import { normalizeBundleComponentsSnapshot } from "../../src/modules/sales/domain/entities";
import { expandHistoricalBundleComponents } from "../../src/modules/sales/domain/returns";

const P1_FILES = [
  "src/app/presentation/catalog/catalog-workspace.tsx",
  "src/modules/sales/domain/entities.ts",
  "src/modules/sales/domain/returns.ts",
] as const;

const STITCH_DOMAIN_FILES = [
  "src/shared/primitives/identifiers.ts", "src/shared/primitives/result.ts", "src/shared/primitives/money.ts",
  "src/modules/catalog/domain/identifiers.ts", "src/modules/catalog/domain/bundle-availability.ts",
  "src/modules/inventory/domain/identifiers.ts", "src/modules/inventory/domain/inventory-position.ts",
  "src/modules/sales/domain/identifiers.ts", "src/modules/sales/domain/entities.ts", "src/modules/sales/domain/returns.ts",
] as const;

const CATALOG_INDEX_STUB = 'export type { ProductId, BundleId } from "./domain/identifiers";\n';
const RAC_DTS = 'import type { ReactNode } from "react";\nexport type Key = string | number;\ntype C = (p: Record<string, any> & { onSelectionChange?: (k: Key) => void; children?: ReactNode | ((a: { close: () => void }) => ReactNode) }) => any;\nexport const Button: C, Dialog: C, Input: C, Label: C, Modal: C, ModalOverlay: C, Tab: C, TabList: C, TabPanel: C, Tabs: C, TextField: C;\n';
const TRT_DTS = 'export type SortingState = Array<{ id: string; desc: boolean }>;\nexport const createSortedRowModel: any, rowSortingFeature: any;\nexport function tableFeatures(c: Record<string, any>): any;\nexport function createColumnHelper<F, T>(): { accessor: (k: keyof T | ((r: T) => any), o?: Record<string, any>) => any; display: (o: Record<string, any>) => any; columns: (c: readonly any[]) => any };\nexport function useTable<T>(o: { data: readonly T[] } & Record<string, any>): { FlexRender: any; getHeaderGroups: () => Array<{ id: string; headers: Array<any> }>; getRowModel: () => { rows: Array<{ id: string; original: T; getAllCells: () => Array<any> }> } };\n';

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): readonly string[] {
  return diagnostics.map((d) => {
    const loc = d.file ? d.file.fileName.replace(`${process.cwd()}/`, "") : "<global>";
    return `${loc}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
  });
}

function compileStitchDomainEs2022(): readonly string[] {
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10,
    target: ts.ScriptTarget.ES2022, esModuleInterop: true, strict: true, skipLibCheck: true, noEmit: true,
    types: [], typeRoots: [],
  };
  const baseHost = ts.createCompilerHost(options);
  const catalogIndexTs = resolve(process.cwd(), "src/modules/catalog/index.ts");
  const catalogIndexDts = resolve(process.cwd(), "src/modules/catalog/index.d.ts");
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName) {
      const p = resolve(fileName);
      if (p === catalogIndexTs) return false;
      return p === catalogIndexDts ? true : baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      return resolve(fileName) === catalogIndexDts ? CATALOG_INDEX_STUB : baseHost.readFile(fileName);
    },
    getSourceFile(fileName, languageVersion, onError, shouldCreate) {
      return resolve(fileName) === catalogIndexDts
        ? ts.createSourceFile(fileName, CATALOG_INDEX_STUB, languageVersion)
        : baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreate);
    },
  };
  const roots = STITCH_DOMAIN_FILES.map((p) => resolve(process.cwd(), p));
  return formatDiagnostics(ts.getPreEmitDiagnostics(ts.createProgram(roots, options, host)));
}

function compileCatalogWorkspaceEs2022(): readonly string[] {
  const targetFile = resolve(process.cwd(), "src/app/presentation/catalog/catalog-workspace.tsx");
  const opts: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    jsx: ts.JsxEmit.Preserve, esModuleInterop: true, strict: true, skipLibCheck: true, noEmit: true,
    types: [], typeRoots: [],
  };
  const baseHost = ts.createCompilerHost(opts);
  const racFile = resolve(process.cwd(), "node_modules/__p1_stub_rac.d.ts");
  const trtFile = resolve(process.cwd(), "node_modules/__p1_stub_trt.d.ts");
  const stubs = new Map([["react-aria-components", racFile], ["@tanstack/react-table", trtFile]]);
  const stubSrc = new Map([[racFile, RAC_DTS], [trtFile, TRT_DTS]]);
  const host: ts.CompilerHost = {
    ...baseHost,
    resolveModuleNameLiterals: (lits, file, _ref, o) => lits.map((lit) => {
      const f = stubs.get(lit.text);
      return f ? { resolvedModule: { resolvedFileName: f, extension: ts.Extension.Dts, isExternalLibraryImport: true } } : ts.resolveModuleName(lit.text, file, o, baseHost);
    }),
    getSourceFile: (f, v, e, c) => { const s = stubSrc.get(resolve(f)); return s === undefined ? baseHost.getSourceFile(f, v, e, c) : ts.createSourceFile(f, s, v); },
  };
  const program = ts.createProgram([targetFile], opts, host);
  return formatDiagnostics(ts.getPreEmitDiagnostics(program, program.getSourceFile(targetFile)));
}

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), "utf8");
}

function transpileEs2022Cjs(relativePath: string): string {
  return ts.transpileModule(readRepoFile(relativePath), {
    fileName: relativePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText;
}

function runInEs2022Realm(script: string, sources: ReadonlyMap<string, string>): string {
  const context = vm.createContext({ __sources: Object.fromEntries(sources) });
  vm.runInContext("delete Array.prototype.toSorted;", context);
  return String(vm.runInContext(script, context));
}

const DOMAIN_HARNESS = `
const hasToSorted = "toSorted" in Array.prototype;
const cache = {};
function load(name) {
  if (cache[name]) return cache[name].exports;
  const mod = { exports: {} };
  cache[name] = mod;
  const req = (spec) => {
    if (spec === "./result") return load("result");
    if (spec === "../../../shared/primitives/money") return load("money");
    throw new Error("Unexpected import: " + spec);
  };
  new Function("require", "module", "exports", __sources[name])(req, mod, mod.exports);
  return mod.exports;
}
const entities = load("entities");
const returns = load("returns");
const bundleInput = [
  { productId: "prod-c", requiredQuantity: 3n },
  { productId: "prod-a", requiredQuantity: 1n },
  { productId: "prod-b", requiredQuantity: 2n },
];
const normalized = entities.normalizeBundleComponentsSnapshot(bundleInput);
const returnInput = [
  { productId: "prod-z", requiredQuantity: "4" },
  { productId: "prod-a", requiredQuantity: "2" },
  { productId: "prod-m", requiredQuantity: "3" },
];
const expanded = returns.expandHistoricalBundleComponents(returnInput, 5n);
JSON.stringify({
  hasToSorted,
  bundleInputOrder: bundleInput.map((e) => e.productId),
  normalized: normalized.map((e) => ({ productId: e.productId, requiredQuantity: e.requiredQuantity.toString() })),
  returnInputOrder: returnInput.map((e) => e.productId),
  expanded: expanded.map((e) => ({ productId: e.productId, quantity: e.quantity.toString() })),
});
`;

const CATALOG_HARNESS = `
const hasToSorted = "toSorted" in Array.prototype;
const React = { Fragment: "Fragment", createElement(type, props, ...children) { return { type, props: props ?? {}, children }; } };
const tag = (name) => name;
const stubs = {
  react: { useEffect() {}, useMemo(fn) { return fn(); }, useRef(v) { return { current: v }; }, useState(v) { return [v, () => {}]; } },
  "@tanstack/react-table": {
    createColumnHelper() { return { accessor(k, o) { return { k, o }; }, columns(c) { return c; } }; },
    createSortedRowModel() { return {}; }, rowSortingFeature: {}, tableFeatures(c) { return c; }, useTable() { return {}; },
  },
  "react-aria-components": {
    Button: tag("Button"), Dialog: tag("Dialog"), Input: tag("Input"), Label: tag("Label"), Modal: tag("Modal"),
    ModalOverlay: tag("ModalOverlay"), Tab: tag("Tab"), TabList: tag("TabList"), TabPanel: tag("TabPanel"), Tabs: tag("Tabs"), TextField: tag("TextField"),
  },
  "../app-shell": { AppShell: tag("AppShell") },
  "../icons": { Icon: tag("Icon") },
  "./catalog-mutation-dialogs": { ArchiveCatalogDialog: tag("A"), CreateBundleDialog: tag("B"), CreateProductDialog: tag("P"), EditPricingDialog: tag("E") },
  "./catalog-presentation": { catalogStatusDescription(s) { return s; }, catalogStatusLabel(s) { return s; }, filterCatalogItems(i) { return i; } },
};
const mod = { exports: {} };
const req = (spec) => { if (spec in stubs) return stubs[spec]; throw new Error("Unexpected import: " + spec); };
new Function("require", "module", "exports", "React", __sources.catalogWorkspace)(req, mod, mod.exports, React);
const { ProductThumbnail, DetailDrawer } = mod.exports.__p1TestHooks;
const item = (media) => ({
  id: "item-1", kind: "PRODUCT", name: "Desk Lamp", subtitle: "Lighting", sku: "LAMP-1", status: "ACTIVE",
  retailPriceLabel: "PHP 100.00", technicianPriceLabel: "PHP 90.00", acquisitionCostLabel: "PHP 50.00",
  retailPriceInput: "100.00", technicianPriceInput: "90.00", acquisitionCostInput: "50.00", media,
});
function collectKeys(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const c of node) collectKeys(c, out); return; }
  if (node.type === "Dialog" && typeof node.children?.[0] === "function") { collectKeys(node.children[0]({ close() {} }), out); return; }
  if (node.type === "li") out.push(node.props.key);
  if (node.children) collectKeys(node.children, out);
}
const primaryMedia = [
  { id: "m-pos2", alt: "Pos 2 primary", position: 2, isPrimary: true, tone: "GREEN" },
  { id: "m-pos0", alt: "Pos 0 secondary", position: 0, isPrimary: false, tone: "BLUE" },
  { id: "m-pos1", alt: "Pos 1 primary", position: 1, isPrimary: true, tone: "VIOLET" },
];
const tiedMedia = [
  { id: "m-pos3", alt: "Pos 3 secondary", position: 3, isPrimary: false, tone: "SLATE" },
  { id: "m-tied-a", alt: "First tied primary", position: 1, isPrimary: true, tone: "BLUE" },
  { id: "m-tied-b", alt: "Second tied primary", position: 1, isPrimary: true, tone: "AMBER" },
];
const noPrimaryMedia = [
  { id: "m-first-pos2", alt: "First input pos 2", position: 2, isPrimary: false, tone: "AMBER" },
  { id: "m-second-pos0", alt: "Second input pos 0", position: 0, isPrimary: false, tone: "BLUE" },
];
const drawerMedia = [
  { id: "img-pos2", alt: "Image pos 2", position: 2, isPrimary: false, tone: "SLATE" },
  { id: "img-pos1-a", alt: "Image pos 1 first", position: 1, isPrimary: true, tone: "BLUE" },
  { id: "img-pos0", alt: "Image pos 0", position: 0, isPrimary: false, tone: "GREEN" },
  { id: "img-pos1-b", alt: "Image pos 1 second", position: 1, isPrimary: false, tone: "AMBER" },
];
const primaryNode = ProductThumbnail({ item: item(primaryMedia) });
const tiedNode = ProductThumbnail({ item: item(tiedMedia) });
const noPrimaryNode = ProductThumbnail({ item: item(noPrimaryMedia) });
const emptyNode = ProductThumbnail({ item: item([]) });
const drawerOrder = [];
collectKeys(DetailDrawer({ item: item(drawerMedia), canArchive: false, canManagePricing: false, onOpenChange() {} }), drawerOrder);
JSON.stringify({
  hasToSorted,
  primaryAlt: primaryNode.props["aria-label"], primaryClass: primaryNode.props.className, primaryInputOrder: primaryMedia.map((m) => m.id),
  tiedAlt: tiedNode.props["aria-label"], tiedInputOrder: tiedMedia.map((m) => m.id),
  noPrimaryAlt: noPrimaryNode.props["aria-label"], noPrimaryClass: noPrimaryNode.props.className, noPrimaryInputOrder: noPrimaryMedia.map((m) => m.id),
  emptyAlt: emptyNode.props["aria-label"], emptyClass: emptyNode.props.className,
  drawerOrder, drawerInputOrder: drawerMedia.map((m) => m.id),
});
`;

const EXPECTED_DOMAIN_VM_RESULT = {
  hasToSorted: false,
  bundleInputOrder: ["prod-c", "prod-a", "prod-b"],
  normalized: [{ productId: "prod-a", requiredQuantity: "1" }, { productId: "prod-b", requiredQuantity: "2" }, { productId: "prod-c", requiredQuantity: "3" }],
  returnInputOrder: ["prod-z", "prod-a", "prod-m"],
  expanded: [{ productId: "prod-a", quantity: "10" }, { productId: "prod-m", quantity: "15" }, { productId: "prod-z", quantity: "20" }],
};

describe("ES2022 sales domain sort compatibility", () => {
  let stitchDomainDiagnostics: readonly string[] = [];
  beforeAll(() => { stitchDomainDiagnostics = compileStitchDomainEs2022(); });
  it("sorts bundle snapshots and return expansions canonically without mutating input", () => {
    const snapshotInput = [{ productId: "prod-c", requiredQuantity: BigInt(3) }, { productId: "prod-a", requiredQuantity: BigInt(1) }, { productId: "prod-b", requiredQuantity: BigInt(2) }];
    expect(normalizeBundleComponentsSnapshot(snapshotInput)).toEqual([{ productId: "prod-a", requiredQuantity: BigInt(1) }, { productId: "prod-b", requiredQuantity: BigInt(2) }, { productId: "prod-c", requiredQuantity: BigInt(3) }]);
    expect(snapshotInput.map((entry) => entry.productId)).toEqual(["prod-c", "prod-a", "prod-b"]);

    const returnInput = [
      { productId: "prod-z", requiredQuantity: "4" },
      { productId: "prod-a", requiredQuantity: "2" },
      { productId: "prod-m", requiredQuantity: "3" },
    ];
    expect(expandHistoricalBundleComponents(returnInput, BigInt(5))).toEqual([
      { productId: "prod-a", quantity: BigInt(10) },
      { productId: "prod-m", quantity: BigInt(15) },
      { productId: "prod-z", quantity: BigInt(20) },
    ]);
    expect(returnInput.map((entry) => entry.productId)).toEqual(["prod-z", "prod-a", "prod-m"]);
  });

  it("executes sales domain sorting in an ES2022 VM realm without Array.prototype.toSorted", () => {
    const sources = new Map<string, string>([
      ["result", transpileEs2022Cjs("src/shared/primitives/result.ts")],
      ["money", transpileEs2022Cjs("src/shared/primitives/money.ts")],
      ["entities", transpileEs2022Cjs("src/modules/sales/domain/entities.ts")],
      ["returns", transpileEs2022Cjs("src/modules/sales/domain/returns.ts")],
    ]);
    expect(JSON.parse(runInEs2022Realm(DOMAIN_HARNESS, sources))).toEqual(EXPECTED_DOMAIN_VM_RESULT);
  });

  it("typechecks the full STITCH++ domain closure cleanly under TypeScript ES2022", () => {
    expect(stitchDomainDiagnostics).toEqual([]);
  });
});

describe("ES2022 catalog presentation sort compatibility", () => {
  let catalogWorkspaceDiagnostics: readonly string[] = [];
  beforeAll(() => { catalogWorkspaceDiagnostics = compileCatalogWorkspaceEs2022(); });
  it("keeps all three P1 files free of Array.prototype.toSorted calls", () => {
    for (const relativePath of P1_FILES) {
      expect(readRepoFile(relativePath)).not.toContain(".toSorted(");
    }
  });

  it("typechecks catalog-workspace.tsx cleanly under TypeScript ES2022 + DOM", () => {
    expect(catalogWorkspaceDiagnostics).toEqual([]);
  });

  it("preserves thumbnail sorting, stability, immutability, and no-primary fallback without toSorted", () => {
    const compiled = `${transpileEs2022Cjs("src/app/presentation/catalog/catalog-workspace.tsx")}
exports.__p1TestHooks = { ProductThumbnail, DetailDrawer };
`;
    const serialized = runInEs2022Realm(CATALOG_HARNESS, new Map<string, string>([["catalogWorkspace", compiled]]));
    expect(JSON.parse(serialized)).toEqual({
      hasToSorted: false,
      primaryAlt: "Pos 1 primary",
      primaryClass: "product-thumbnail tone-violet",
      primaryInputOrder: ["m-pos2", "m-pos0", "m-pos1"],
      tiedAlt: "First tied primary",
      tiedInputOrder: ["m-pos3", "m-tied-a", "m-tied-b"],
      noPrimaryAlt: "First input pos 2",
      noPrimaryClass: "product-thumbnail tone-amber",
      noPrimaryInputOrder: ["m-first-pos2", "m-second-pos0"],
      emptyAlt: "Desk Lamp has no image",
      emptyClass: "product-thumbnail tone-slate",
      drawerOrder: ["img-pos0", "img-pos1-a", "img-pos1-b", "img-pos2"],
      drawerInputOrder: ["img-pos2", "img-pos1-a", "img-pos0", "img-pos1-b"],
    });
  });
});
