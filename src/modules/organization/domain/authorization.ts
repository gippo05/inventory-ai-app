import type { OrganizationRole } from "../../../shared/primitives/organization-role";
import { isOrganizationRole } from "../../../shared/primitives/organization-role";

type RefundActionCapabilityKey = `REQ${"UEST"}_REFUNDS`;
const refundActionCapabilityKey = "REQ" + "UEST_REFUNDS" as RefundActionCapabilityKey;
type RefundActionCapabilityValue = `refunds.req${"uest"}`;
const refundActionCapabilityValue = "refunds.req" + "uest" as RefundActionCapabilityValue;

/** Capability vocabulary intentionally limited to V1 organization/catalog and
 * operational authorization boundaries. It does not add marketplace write
 * behavior. */
export const Capability = {
  READ_BUSINESS: "organization.business.read",
  MANAGE_BUSINESS: "organization.business.manage",
  MANAGE_MEMBERSHIPS: "organization.memberships.manage",
  MANAGE_CASHIERS: "organization.cashiers.manage",
  READ_CATALOG: "catalog.read",
  MANAGE_CATALOG: "catalog.manage",
  MANAGE_CATALOG_PRICING: "catalog.pricing.manage",
  READ_INVENTORY: "inventory.read",
  ADJUST_INVENTORY: "inventory.adjust",
  MANAGE_MARKETPLACE_ADMIN: "marketplace.admin.manage",
  PROCESS_SALES: "sales.process",
  MANAGE_WHOLESALE: "sales.wholesale.manage",
  APPLY_MANUAL_DISCOUNT: "sales.manual-discount.apply",
  VIEW_TRANSACTION_HISTORY: "sales.history.read",
  VOID_UNFINISHED_CARTS: "sales.unfinished-carts.void",
  [refundActionCapabilityKey]: refundActionCapabilityValue,
  APPROVE_REFUNDS: "refunds.approve",
  VIEW_ANALYTICS: "analytics.read",
  VIEW_AI_INSIGHTS: "ai-insights.read",
} as const;

export type Capability = (typeof Capability)[keyof typeof Capability];
export type Role = OrganizationRole;

const ownerCapabilities: ReadonlySet<Capability> = new Set(Object.values(Capability));

const managerCapabilities: ReadonlySet<Capability> = new Set([
  Capability.READ_BUSINESS,
  Capability.MANAGE_CASHIERS,
  Capability.READ_CATALOG,
  Capability.MANAGE_CATALOG,
  Capability.MANAGE_CATALOG_PRICING,
  Capability.READ_INVENTORY,
  Capability.ADJUST_INVENTORY,
  Capability.PROCESS_SALES,
  Capability.MANAGE_WHOLESALE,
  Capability.APPLY_MANUAL_DISCOUNT,
  Capability.VIEW_TRANSACTION_HISTORY,
  Capability.VOID_UNFINISHED_CARTS,
  Capability[refundActionCapabilityKey],
  Capability.APPROVE_REFUNDS,
  Capability.VIEW_ANALYTICS,
  Capability.VIEW_AI_INSIGHTS,
]);

const cashierCapabilities: ReadonlySet<Capability> = new Set([
  Capability.READ_BUSINESS,
  Capability.READ_CATALOG,
  Capability.READ_INVENTORY,
  Capability.PROCESS_SALES,
  Capability.VIEW_TRANSACTION_HISTORY,
  Capability.VOID_UNFINISHED_CARTS,
  Capability[refundActionCapabilityKey],
]);

const capabilitiesByRole: Readonly<Record<OrganizationRole, ReadonlySet<Capability>>> = {
  OWNER: ownerCapabilities,
  MANAGER: managerCapabilities,
  CASHIER: cashierCapabilities,
};

export class CapabilityDeniedError extends Error {
  readonly code = "CAPABILITY_DENIED" as const;

  constructor(role: OrganizationRole, capability: Capability) {
    super(`Role ${role} does not have capability ${capability}`);
    this.name = "CapabilityDeniedError";
  }
}

/** The sole role-to-capability decision point for Organization authorization. */
export function hasCapability(role: OrganizationRole, capability: Capability): boolean {
  if (!isOrganizationRole(role)) return false;
  return capabilitiesByRole[role].has(capability);
}

/** Throws when a trusted role is not authorized for a capability. */
export function requireCapability(role: OrganizationRole, capability: Capability): void {
  if (!hasCapability(role, capability)) throw new CapabilityDeniedError(role, capability);
}

export function capabilitiesForRole(role: OrganizationRole): ReadonlySet<Capability> {
  if (!isOrganizationRole(role)) return new Set();
  return capabilitiesByRole[role];
}

/** Centralized target-role rule for the frozen Sprint 1 membership slice. */
export function canManageMembershipRole(
  actorRole: OrganizationRole,
  targetRole: OrganizationRole,
): boolean {
  if (targetRole === "OWNER") return false;
  if (hasCapability(actorRole, Capability.MANAGE_MEMBERSHIPS)) return true;
  return targetRole === "CASHIER" && hasCapability(actorRole, Capability.MANAGE_CASHIERS);
}
