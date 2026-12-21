import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class TestCompletePhysicalSaleError extends Error {
    readonly code: string;

    constructor(code: string) {
      super(`CompletePhysicalSale failed: ${code}`);
      this.name = "CompletePhysicalSaleError";
      this.code = code;
    }
  }

  return {
    CompletePhysicalSaleError: TestCompletePhysicalSaleError,
    createRequestSupabaseClient: vi.fn<() => Promise<Record<string, never>>>(),
    createSalesRequestRuntime: vi.fn<(supabase: RequestBoundSupabaseClient, selection: SalesRequestSelection) => Promise<ActionRuntime>>(),
    parseCatalogSelection: vi.fn<(values: { readonly businessId: string; readonly locationId: string }) => {
      readonly ok: true;
      readonly selection: { readonly businessId: string; readonly locationId: string };
    }>(),
    revalidatePath: vi.fn<(originalPath: string, type?: "layout" | "page") => undefined>(),
  };
});

interface ActionRuntime {
  readonly completePhysicalSale: {
    readonly execute: (command: CompletePhysicalSaleCommand) => Promise<ReturnType<typeof successfulSale>>;
  };
  readonly close: () => Promise<void>;
}

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("../../src/app/server/supabase", () => ({ createRequestSupabaseClient: mocks.createRequestSupabaseClient }));
vi.mock("../../src/app/server/catalog-selection", () => ({ parseCatalogSelection: mocks.parseCatalogSelection }));
vi.mock("../../src/modules/sales", () => ({
  CompletePhysicalSaleError: mocks.CompletePhysicalSaleError,
  createSalesRequestRuntime: mocks.createSalesRequestRuntime,
}));

import { completePhysicalSaleAction } from "../../src/app/actions/pos-actions";
import type { RequestBoundSupabaseClient } from "../../src/modules/organization";
import type { CompletePhysicalSaleCommand, SalesRequestSelection } from "../../src/modules/sales";
import { asBusinessId, asLocationId } from "../../src/shared/primitives/identifiers";
import { Money, V1_OPERATING_CURRENCY } from "../../src/shared/primitives/money";

const PRODUCT_ID = "33333333-3333-4333-8333-333333333333";
const selection = {
  businessId: asBusinessId("11111111-1111-4111-8111-111111111111"),
  locationId: asLocationId("22222222-2222-4222-8222-222222222222"),
};

function checkoutFormData(): FormData {
  const formData = new FormData();
  formData.set("payload", JSON.stringify({
    idempotencyKey: "pos-action-test-attempt",
    lines: [{
      targetType: "PRODUCT",
      targetId: PRODUCT_ID,
      quantity: "1",
      selectedPriceTier: "RETAIL",
      expectedBaseUnitPrice: { minorUnits: "10000", currency: V1_OPERATING_CURRENCY },
      manualDiscountPerUnit: null,
    }],
    payments: [{
      method: "CASH",
      amount: { minorUnits: "10000", currency: V1_OPERATING_CURRENCY },
      externalReference: null,
    }],
  }));
  return formData;
}

function successfulSale() {
  const total = Money.fromMinorUnits(BigInt(10000), V1_OPERATING_CURRENCY);
  const zero = Money.zero(V1_OPERATING_CURRENCY);
  return {
    orderId: "order-pos-action-test",
    totalAmount: total,
    paidAmount: total,
    outstandingAmount: zero,
    items: [{
      targetType: "PRODUCT" as const,
      targetId: PRODUCT_ID,
      name: "POS Action Product",
      sku: "POS-ACTION-1",
      quantity: BigInt(1),
      selectedPriceTier: "RETAIL" as const,
      baseUnitPrice: total,
      manualDiscountPerUnit: zero,
      finalUnitPrice: total,
      lineTotal: total,
    }],
    payments: [{ method: "CASH" as const, amount: total, externalReference: null }],
    completedAt: new Date("2026-09-01T00:00:00.000Z"),
  };
}

function configureRuntime(options: { readonly error?: unknown } = {}) {
  const runtime = {
    completePhysicalSale: {
      execute: vi.fn<(command: CompletePhysicalSaleCommand) => Promise<ReturnType<typeof successfulSale>>>(),
    },
    close: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
  if (options.error) runtime.completePhysicalSale.execute.mockRejectedValue(options.error);
  else runtime.completePhysicalSale.execute.mockResolvedValue(successfulSale());
  mocks.createSalesRequestRuntime.mockResolvedValue(runtime);
  return runtime;
}

async function runAction() {
  return completePhysicalSaleAction(selection, { status: "IDLE" }, checkoutFormData());
}

describe("POS action confirmed-outcome boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createRequestSupabaseClient.mockResolvedValue({});
    mocks.parseCatalogSelection.mockImplementation((input: { readonly businessId: string; readonly locationId: string }) => ({ ok: true, selection: input }));
    mocks.revalidatePath.mockImplementation(() => {});
  });

  it("keeps SUCCESS when cache revalidation fails after the sale commits", async () => {
    const runtime = configureRuntime();
    mocks.revalidatePath.mockImplementation(() => {
      throw new Error("cache unavailable");
    });

    const outcome = await runAction();

    expect(outcome).toMatchObject({ status: "SUCCESS", result: { orderId: "order-pos-action-test" } });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/pos");
    expect(runtime.completePhysicalSale.execute).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(outcome)).not.toMatch(/cogs|cost|margin|profit/i);
  });

  it("keeps SUCCESS when runtime cleanup fails after the sale commits", async () => {
    const runtime = configureRuntime();
    runtime.close.mockRejectedValue(new Error("runtime close failed"));

    const outcome = await runAction();

    expect(outcome).toMatchObject({ status: "SUCCESS", result: { orderId: "order-pos-action-test" } });
    expect(runtime.completePhysicalSale.execute).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(outcome)).not.toContain("runtime close failed");
  });

  it("keeps underlying sale failures safe and cart-preserved", async () => {
    const runtime = configureRuntime({ error: new mocks.CompletePhysicalSaleError("PRICE_CHANGED") });

    const outcome = await runAction();

    expect(outcome).toMatchObject({
      status: "ERROR",
      code: "PRICE_CHANGED",
      cartPreserved: true,
    });
    expect(JSON.stringify(outcome)).not.toContain("CompletePhysicalSale failed");
    expect(runtime.completePhysicalSale.execute).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("does not expose internal error details from an unexpected failure", async () => {
    const runtime = configureRuntime({ error: new Error("COGS=9000; acquisition cost and margin are internal") });

    const outcome = await runAction();

    expect(outcome).toMatchObject({
      status: "ERROR",
      code: "PERSISTENCE_FAILED",
      cartPreserved: true,
      message: "The sale could not be confirmed. Your cart is unchanged; you can safely review it and try again.",
    });
    expect(JSON.stringify(outcome)).not.toMatch(/COGS|acquisition cost|margin|profit/i);
    expect(runtime.close).toHaveBeenCalledOnce();
  });
});
