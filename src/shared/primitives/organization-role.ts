/**
 * The only V1 organization roles. This is a value-only primitive so trusted
 * execution context can carry the role without importing Organization's
 * application or infrastructure layers.
 */
export const ORGANIZATION_ROLES = ["OWNER", "MANAGER", "CASHIER"] as const;

export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

export function isOrganizationRole(value: unknown): value is OrganizationRole {
  return typeof value === "string" && (ORGANIZATION_ROLES as readonly string[]).includes(value);
}
