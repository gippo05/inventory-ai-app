import { describe, expect, it } from "vitest";

import { createOrderDetailErrorViewModel } from "../../src/app/presentation/orders/orders-view-model-adapter";
import {
  isRefundRequestStatus,
  isReturnItemState,
  REFUND_REQUEST_STATUSES,
  RETURN_ITEM_STATES,
} from "../../src/modules/sales";
import { getAppEnvironment } from "../../src/shared/config/env";
import {
  isV1OperatingCurrency,
  Money,
  requireV1OperatingCurrency,
  V1_OPERATING_CURRENCY,
} from "../../src/shared/primitives/money";
import { isOrganizationRole, ORGANIZATION_ROLES } from "../../src/shared/primitives/organization-role";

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

describe("isOrganizationRole", () => {
  it("accepts every declared organization role", () => {
    for (const role of ORGANIZATION_ROLES) {
      expect(isOrganizationRole(role)).toBe(true);
    }
  });

  it("rejects near-miss strings, numbers, and nullish values", () => {
    expect(isOrganizationRole("OWNER ")).toBe(false);
    expect(isOrganizationRole("owner")).toBe(false);
    expect(isOrganizationRole("ADMIN")).toBe(false);
    expect(isOrganizationRole(42)).toBe(false);
    expect(isOrganizationRole(null)).toBe(false);
  });
});

describe("V1 operating currency", () => {
  it("is the currency V1 Money snapshots round-trip through", () => {
    expect(V1_OPERATING_CURRENCY).toBe("PHP");
    const money = Money.fromMinorUnits(BigInt(1500), V1_OPERATING_CURRENCY);
    expect(money.currency).toBe(V1_OPERATING_CURRENCY);
    expect(isV1OperatingCurrency(money)).toBe(true);
    expect(() => requireV1OperatingCurrency(money)).not.toThrow();
  });

  it("rejects foreign currencies at the operating-currency boundary", () => {
    const usd = Money.fromMinorUnits(BigInt(1500), "USD");
    expect(isV1OperatingCurrency(usd)).toBe(false);
    expect(() => requireV1OperatingCurrency(usd)).toThrow("V1 operating currency must be PHP");
  });
});

describe("createOrderDetailErrorViewModel", () => {
  it("falls back to empty identifiers and zeroed V1-currency amounts", () => {
    const model = createOrderDetailErrorViewModel("load failed");
    expect(model.businessId).toBe("");
    expect(model.locationId).toBe("");
    expect(model.totalAmount).toEqual({ minorUnits: "0", currency: V1_OPERATING_CURRENCY });
    expect(model.paidAmount).toEqual({ minorUnits: "0", currency: V1_OPERATING_CURRENCY });
    expect(model.outstandingAmount).toEqual({ minorUnits: "0", currency: V1_OPERATING_CURRENCY });
  });
});

describe("getAppEnvironment", () => {
  it("defaults to local and accepts each declared environment", () => {
    withAppEnv(null, () => {
      expect(getAppEnvironment()).toBe("local");
    });
    for (const environment of ["local", "staging", "production"]) {
      withAppEnv(environment, () => {
        expect(getAppEnvironment()).toBe(environment);
      });
    }
  });

  it("rejects an undeclared environment", () => {
    withAppEnv("qa", () => {
      expect(() => getAppEnvironment()).toThrow("APP_ENV must be one of: local, staging, production");
    });
  });
});

describe("return query enum guards", () => {
  it("accepts every declared return item state and refund request status", () => {
    for (const state of RETURN_ITEM_STATES) expect(isReturnItemState(state)).toBe(true);
    for (const status of REFUND_REQUEST_STATUSES) expect(isRefundRequestStatus(status)).toBe(true);
  });

  it("rejects near-miss and empty values", () => {
    expect(isReturnItemState("RECORDED ")).toBe(false);
    expect(isReturnItemState("DELIVERED")).toBe(false);
    expect(isReturnItemState("")).toBe(false);
    expect(isRefundRequestStatus("APPROVED ")).toBe(false);
    expect(isRefundRequestStatus("PENDING ")).toBe(false);
    expect(isRefundRequestStatus("")).toBe(false);
  });
});
