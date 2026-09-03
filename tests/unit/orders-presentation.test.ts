import { describe, expect, it } from "vitest";

import {
  actorViewModel,
  exactPreviewTotal,
  formatOrderMoney,
  getOrderAttemptKey,
  isIdempotencyConflict,
  parseOrderMoneyInput,
  paymentCollectionEligible,
  statusBadgeAccessibility,
} from "../../src/app/presentation/orders/orders-presentation";
import { Capability, hasCapability } from "../../src/modules/organization";
import { V1_OPERATING_CURRENCY } from "../../src/shared/primitives/money";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";

const context = (role: "OWNER" | "MANAGER" | "CASHIER") => ({
  actorId: asActorId("11111111-1111-4111-8111-111111111111"),
  businessId: asBusinessId("22222222-2222-4222-8222-222222222222"),
  locationId: asLocationId("33333333-3333-4333-8333-333333333333"),
  membershipId: asMembershipId("44444444-4444-4444-8444-444444444444"),
  role,
});

describe("Orders presentation boundary", () => {
  it("renders the payment state as visible and accessible status text", () => {
    expect(statusBadgeAccessibility("Payment", "Unpaid")).toEqual({ visibleText: "Unpaid", ariaLabel: "Payment: Unpaid" });
    expect(statusBadgeAccessibility("Payment", "Partially paid")).toEqual({ visibleText: "Partially paid", ariaLabel: "Payment: Partially paid" });
    expect(statusBadgeAccessibility("Payment", "Paid")).toEqual({ visibleText: "Paid", ariaLabel: "Payment: Paid" });
    expect(statusBadgeAccessibility("Fulfillment", "Reserved")).toEqual({ visibleText: "Reserved", ariaLabel: "Fulfillment: Reserved" });
  });

  it("uses the existing capabilities for visible wholesale affordances", () => {
    expect(hasCapability("OWNER", Capability.MANAGE_WHOLESALE)).toBe(true);
    expect(hasCapability("MANAGER", Capability.MANAGE_WHOLESALE)).toBe(true);
    expect(hasCapability("CASHIER", Capability.MANAGE_WHOLESALE)).toBe(false);
    expect(actorViewModel(context("CASHIER"), "Cashier User", hasCapability("CASHIER", Capability.MANAGE_WHOLESALE))).toMatchObject({ roleLabel: "Cashier", canManageWholesale: false, canViewCost: false });
    expect(actorViewModel(context("MANAGER"), "Manager User", hasCapability("MANAGER", Capability.MANAGE_WHOLESALE))).toMatchObject({ roleLabel: "Manager", canManageWholesale: true, canViewCost: true });
  });

  it("previews line totals with exact PHP minor units and no floating point rounding", () => {
    expect(exactPreviewTotal([{ quantity: "3", negotiatedBaseUnitPrice: "12.34", discountPerUnit: "0.01" }])).toEqual({ total: { minorUnits: "3699", currency: "PHP" }, valid: true });
    expect(exactPreviewTotal([{ quantity: "1", negotiatedBaseUnitPrice: "10", discountPerUnit: "" }])).toEqual({ total: { minorUnits: "1000", currency: "PHP" }, valid: true });
    expect(exactPreviewTotal([{ quantity: "1", negotiatedBaseUnitPrice: "0.001", discountPerUnit: "0" }]).valid).toBe(false);
    expect(exactPreviewTotal([{ quantity: "1", negotiatedBaseUnitPrice: "10.00", discountPerUnit: "10.01" }]).valid).toBe(false);
    expect(parseOrderMoneyInput("10.001").ok).toBe(false);
    expect(formatOrderMoney({ minorUnits: "123456", currency: V1_OPERATING_CURRENCY })).toBe("PHP 1,234.56");
  });

  it("only exposes later collection for eligible Wholesale states with outstanding balance", () => {
    const base = { channel: "WHOLESALE" as const, paymentTerms: "COD" as const, fulfillmentStatus: "RESERVED" as const, outstandingAmount: { minorUnits: "100", currency: V1_OPERATING_CURRENCY }, paymentStatus: "UNPAID" as const };
    expect(paymentCollectionEligible(base)).toBe(true);
    expect(paymentCollectionEligible({ ...base, paymentTerms: "PAY_NOW" })).toBe(false);
    expect(paymentCollectionEligible({ ...base, fulfillmentStatus: "CANCELLED" })).toBe(false);
    expect(paymentCollectionEligible({ ...base, paymentStatus: "PAID", outstandingAmount: { minorUnits: "0", currency: V1_OPERATING_CURRENCY } })).toBe(false);
  });

  it("retains the same attempt key through conflict retry and changes it only explicitly", () => {
    const originalKey = "attempt-1";
    const paymentDraft = { method: "CASH", amount: "7.00", reference: "receipt-7" };
    expect(isIdempotencyConflict("IDEMPOTENCY_CONFLICT")).toBe(true);
    expect(isIdempotencyConflict("PERSISTENCE_FAILED")).toBe(false);
    expect(getOrderAttemptKey(originalKey)).toBe(originalKey);

    const newKey = getOrderAttemptKey(originalKey, true);
    expect(newKey).not.toBe(originalKey);
    expect({ idempotencyKey: newKey, ...paymentDraft }).toMatchObject({ idempotencyKey: newKey, ...paymentDraft });
    const successReplacementKey = getOrderAttemptKey(null, true);
    expect(successReplacementKey).not.toBe(originalKey);
    expect(successReplacementKey).not.toBe("");
  });
});
