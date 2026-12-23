import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  AddBusinessMembership,
  type MembershipExecutionContextProvider,
  type MembershipManagementRepositoryFactory,
} from "../../src/modules/organization";
import { asActorId } from "../../src/shared/primitives/identifiers";
import type { TransactionManager } from "../../src/shared/primitives/transaction";

interface ExtractedRegex {
  readonly pattern: string;
  readonly flags: string;
}

interface AffectedSource {
  readonly path: string;
  readonly name: string;
}

const AFFECTED_SOURCES: readonly AffectedSource[] = [
  { path: "src/app/actions/catalog-actions.ts", name: "UUID_PATTERN" },
  { path: "src/app/actions/orders-actions.ts", name: "UUID_PATTERN" },
  { path: "src/app/actions/pos-actions.ts", name: "UUID_PATTERN" },
  { path: "src/app/actions/returns-actions.ts", name: "uuid" },
  { path: "src/app/server/catalog-selection.ts", name: "UUID_PATTERN" },
  { path: "src/app/server/returns-query.ts", name: "UUID_PATTERN" },
  { path: "src/modules/organization/application/membership-management.ts", name: "UUID_PATTERN" },
  { path: "src/modules/sales/application/commands/return-workflow.ts", name: "UUID" },
  { path: "src/modules/sales/application/commands/wholesale-order-lifecycle.ts", name: "WHOLESALE_ORDER_ID_PATTERN" },
];

const LOWERCASE_UUID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const UPPERCASE_UUID = "F47AC10B-58CC-4372-A567-0E02B2C3D479";
const MIXED_CASE_UUID = "f47Ac10B-58cC-4372-a567-0E02b2c3D479";
const MALFORMED_UUIDS = [
  "not-a-uuid",
  "f47ac10b-58cc-4372-a567-0e02b2c3d47",
  "g47ac10b-58cc-4372-a567-0e02b2c3d479",
  "f47ac10b-58cc-4372-a567-0e02b2c3d4799",
];
const STRICT_VARIANT_UUIDS = [
  "f47ac10b-58cc-9372-a567-0e02b2c3d479",
  "f47ac10b-58cc-4372-c567-0e02b2c3d479",
];

function readSource(path: string): string {
  return readFileSync(path, "utf8");
}

function extractUuidRegex(source: string, name: string): ExtractedRegex {
  const declaration = new RegExp(`const ${name} = /(.*)/([a-z]*);`, "u");
  const match = source.match(declaration);
  if (!match) throw new Error(`missing UUID regex declaration ${name}`);
  return { pattern: match[1], flags: match[2] };
}

function isStrictPattern(pattern: string): boolean {
  return pattern.includes("[1-5]") && pattern.includes("[89ab]");
}

const STRICT_DECLARATIONS: [string, string][] = [];
const GENERIC_DECLARATIONS: [string, string][] = [];
for (const entry of AFFECTED_SOURCES) {
  const pattern = extractUuidRegex(readSource(entry.path), entry.name).pattern;
  if (isStrictPattern(pattern)) STRICT_DECLARATIONS.push([entry.path, entry.name]);
  else GENERIC_DECLARATIONS.push([entry.path, entry.name]);
}

const executionContexts: MembershipExecutionContextProvider = {
  getExecutionContext: () => Promise.resolve(null),
};

const unreachableTransactions: TransactionManager = {
  withinTransaction: () => Promise.reject(new Error("transaction boundary must stay unreachable")),
  withinActorTransaction: () => Promise.reject(new Error("transaction boundary must stay unreachable")),
};

const unreachableRepositories: MembershipManagementRepositoryFactory = {
  forTransaction: () => {
    throw new Error("repository boundary must stay unreachable");
  },
};

const addBusinessMembership = new AddBusinessMembership({
  executionContexts,
  transactions: unreachableTransactions,
  repositories: unreachableRepositories,
});

describe("uuid regex source flag guardrails", () => {
  it("covers exactly the nine affected UUID declarations", () => {
    expect(AFFECTED_SOURCES.length).toBe(9);
  });

  it("keeps the unicode and case-insensitive flags on every affected UUID regex", () => {
    for (const entry of AFFECTED_SOURCES) {
      const extracted = extractUuidRegex(readSource(entry.path), entry.name);
      expect(extracted.flags).toContain("i");
      expect(extracted.flags).toContain("u");
    }
  });

  it("matches lowercase, uppercase, and mixed-case RFC 4122 UUIDs on every affected regex", () => {
    for (const entry of AFFECTED_SOURCES) {
      const extracted = extractUuidRegex(readSource(entry.path), entry.name);
      const regex = new RegExp(extracted.pattern, extracted.flags);
      expect(regex.test(LOWERCASE_UUID)).toBe(true);
      expect(regex.test(UPPERCASE_UUID)).toBe(true);
      expect(regex.test(MIXED_CASE_UUID)).toBe(true);
    }
  });

  it("proves dropping the i flag rejects uppercase UUIDs while lowercase still matches", () => {
    for (const entry of AFFECTED_SOURCES) {
      const extracted = extractUuidRegex(readSource(entry.path), entry.name);
      const caseSensitive = new RegExp(extracted.pattern, extracted.flags.replace("i", ""));
      expect(caseSensitive.test(UPPERCASE_UUID)).toBe(false);
      expect(caseSensitive.test(MIXED_CASE_UUID)).toBe(false);
      expect(caseSensitive.test(LOWERCASE_UUID)).toBe(true);
    }
  });
});

describe("uuid regex source rejection guardrails", () => {
  it("rejects malformed, non-hex, and wrong-length UUIDs on every affected regex", () => {
    for (const entry of AFFECTED_SOURCES) {
      const extracted = extractUuidRegex(readSource(entry.path), entry.name);
      const regex = new RegExp(extracted.pattern, extracted.flags);
      for (const malformed of MALFORMED_UUIDS) {
        expect(regex.test(malformed)).toBe(false);
      }
    }
  });

  it("classifies the nine declarations into strict and generic UUID patterns", () => {
    expect(STRICT_DECLARATIONS.length).toBe(7);
    expect(GENERIC_DECLARATIONS.length).toBe(2);
  });

  it("separates strict version and variant enforcement from the generic pattern", () => {
    for (const [path, name] of STRICT_DECLARATIONS) {
      const extracted = extractUuidRegex(readSource(path), name);
      const regex = new RegExp(extracted.pattern, extracted.flags);
      for (const rejected of STRICT_VARIANT_UUIDS) {
        expect(regex.test(rejected)).toBe(false);
      }
    }
    for (const [path, name] of GENERIC_DECLARATIONS) {
      const extracted = extractUuidRegex(readSource(path), name);
      const regex = new RegExp(extracted.pattern, extracted.flags);
      for (const accepted of STRICT_VARIANT_UUIDS) {
        expect(regex.test(accepted)).toBe(true);
      }
    }
  });
});

describe("membership command boundary guardrails", () => {
  it("rejects a malformed actor id at the membership command boundary before any persistence", async () => {
    await expect(addBusinessMembership.execute({ targetActorId: asActorId("not-a-uuid"), role: "CASHIER" }))
      .rejects.toThrowError(/INVALID_TARGET_ACTOR_ID/u);
  });

  it("passes an uppercase actor id through boundary validation and fails only on the null context", async () => {
    await expect(addBusinessMembership.execute({ targetActorId: asActorId(UPPERCASE_UUID), role: "CASHIER" }))
      .rejects.toThrowError(/UNAUTHENTICATED/u);
  });
});
