import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createSha256Hex } from "../../src/modules/catalog/application/ports/object-storage";
import {
  HISTORICAL_BUNDLE_SOURCES,
  REFUND_REQUEST_STATUSES,
  RETURN_ITEM_STATES,
  RETURN_TARGET_TYPES,
} from "../../src/modules/sales";
import { currencyCode, InvalidCurrencyCodeError, Money, V1_OPERATING_CURRENCY } from "../../src/shared/primitives/money";
import { getAppEnvironment } from "../../src/shared/config/env";

function withAppEnv(appEnv: string | null, run: () => void): void {
  const original = process.env.APP_ENV;
  try {
    if (appEnv === null) delete process.env.APP_ENV;
    else process.env.APP_ENV = appEnv;
    run();
  } finally {
    delete process.env.APP_ENV;
    if (original !== undefined) process.env.APP_ENV = original;
  }
}

function narrow<T extends string>(value: string, allowed: readonly T[]): T | undefined {
  return allowed.find((entry) => entry === value);
}

describe("getAppEnvironment runtime narrowing", () => {
  it("accepts every declared environment value", () => {
    withAppEnv(null, () => {
      expect(getAppEnvironment()).toBe("local");
    });
    for (const environment of ["local", "staging", "production"]) {
      withAppEnv(environment, () => {
        expect(getAppEnvironment()).toBe(environment);
      });
    }
  });

  it("rejects undeclared, empty, and case-shifted environment values", () => {
    for (const environment of ["qa", "PRODUCTION", "", " local"]) {
      withAppEnv(environment, () => {
        expect(() => getAppEnvironment()).toThrow("APP_ENV must be one of: local, staging, production");
      });
    }
  });
});

describe("currency narrowing for action payloads", () => {
  it("brands the operating currency accepted by Money snapshots", () => {
    expect(currencyCode("PHP")).toBe(V1_OPERATING_CURRENCY);
    const money = Money.fromSnapshot({ minorUnits: "1500", currency: currencyCode("PHP") });
    expect(money.toSnapshot()).toEqual({ minorUnits: "1500", currency: "PHP" });
  });

  it("rejects currency strings outside the ISO 4217 shape", () => {
    for (const candidate of ["php", "P HS", "USDT", ""]) {
      expect(() => currencyCode(candidate)).toThrow(InvalidCurrencyCodeError);
    }
  });
});

describe("Sha256 hex narrowing for stored images", () => {
  it("accepts the lowercase hex digest produced by node crypto", () => {
    const digest = createHash("sha256").update("webp-bytes").digest("hex");
    expect(createSha256Hex(digest)).toEqual({ ok: true, value: digest });
  });

  it("rejects uppercase, short, and non-hex digests", () => {
    for (const candidate of ["A".repeat(64), "a".repeat(63), "z".repeat(64), `${"a".repeat(63)}g`]) {
      expect(createSha256Hex(candidate)).toEqual({ ok: false, error: { code: "INVALID_SHA256_HEX" } });
    }
  });
});

describe("return enum narrowing over literal domains", () => {
  it("finds every declared enum member and nothing else", () => {
    const domains: readonly (readonly string[])[] = [RETURN_ITEM_STATES, RETURN_TARGET_TYPES, HISTORICAL_BUNDLE_SOURCES, REFUND_REQUEST_STATUSES];
    for (const domain of domains) {
      for (const member of domain) {
        expect(narrow(member, domain)).toBe(member);
      }
    }
    expect(narrow("DELIVERED", RETURN_ITEM_STATES)).toBeUndefined();
    expect(narrow("SERVICE", RETURN_TARGET_TYPES)).toBeUndefined();
    expect(narrow("ORDER_ITEM_LIVE", HISTORICAL_BUNDLE_SOURCES)).toBeUndefined();
    expect(narrow("REJECTED ", REFUND_REQUEST_STATUSES)).toBeUndefined();
  });

  it("declares the exact member sets the drizzle parsers validate against", () => {
    expect([...RETURN_ITEM_STATES]).toEqual(["RECORDED", "RECEIVED", "INSPECTED"]);
    expect([...RETURN_TARGET_TYPES]).toEqual(["PRODUCT", "BUNDLE"]);
    expect([...HISTORICAL_BUNDLE_SOURCES]).toEqual(["ORDER_ITEM_SNAPSHOT", "LEGACY_SALE_MOVEMENTS"]);
    expect([...REFUND_REQUEST_STATUSES]).toEqual(["PENDING", "APPROVED", "REJECTED"]);
  });
});
