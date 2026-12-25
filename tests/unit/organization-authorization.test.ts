import { AuthError, createClient, type UserResponse } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import {
  Capability,
  CapabilityDeniedError,
  SupabaseAuthenticatedActorProvider,
  hasCapability,
  requireCapability,
  type RequestBoundSupabaseClient,
} from "../../src/modules/organization";
import {
  ExecutionContextResolutionError,
  ExecutionContextResolver,
  TransactionalExecutionContextResolver,
  type AuthoritativeLocation,
  type AuthoritativeMembership,
  type OrganizationAuthorizationPort,
  type OrganizationAuthorizationPortFactory,
} from "../../src/modules/organization/application/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";

const actorId = asActorId("11111111-1111-1111-1111-111111111111");
const businessId = asBusinessId("22222222-2222-2222-2222-222222222222");
const locationId = asLocationId("33333333-3333-3333-3333-333333333333");
const membershipId = asMembershipId("44444444-4444-4444-4444-444444444444");

describe("organization capabilities", () => {
  it("keeps the frozen role matrix centralized", () => {
    expect(hasCapability("OWNER", Capability.MANAGE_BUSINESS)).toBe(true);
    expect(hasCapability("OWNER", Capability.MANAGE_MARKETPLACE_ADMIN)).toBe(true);

    expect(hasCapability("MANAGER", Capability.MANAGE_CATALOG_PRICING)).toBe(true);
    expect(hasCapability("MANAGER", Capability.MANAGE_CASHIERS)).toBe(true);
    expect(hasCapability("OWNER", Capability.MANAGE_WHOLESALE)).toBe(true);
    expect(hasCapability("MANAGER", Capability.MANAGE_WHOLESALE)).toBe(true);
    expect(hasCapability("OWNER", Capability.MANAGE_RETURNS)).toBe(true);
    expect(hasCapability("MANAGER", Capability.MANAGE_RETURNS)).toBe(true);
    expect(hasCapability("CASHIER", Capability.RECORD_RETURNS)).toBe(true);
    expect(hasCapability("CASHIER", Capability.MANAGE_RETURNS)).toBe(false);
    expect(hasCapability("MANAGER", Capability.MANAGE_MEMBERSHIPS)).toBe(false);
    expect(hasCapability("MANAGER", Capability.MANAGE_BUSINESS)).toBe(false);

    expect(hasCapability("CASHIER", Capability.PROCESS_SALES)).toBe(true);
    expect(Capability.REQUEST_REFUNDS).toBe("refunds.request");
    expect(hasCapability("CASHIER", Capability.REQUEST_REFUNDS)).toBe(true);
    expect(hasCapability("CASHIER", Capability.MANAGE_CATALOG_PRICING)).toBe(false);
    expect(hasCapability("CASHIER", Capability.MANAGE_WHOLESALE)).toBe(false);
    expect(hasCapability("CASHIER", Capability.ADJUST_INVENTORY)).toBe(false);
    expect(hasCapability("CASHIER", Capability.MANAGE_MARKETPLACE_ADMIN)).toBe(false);
    expect(hasCapability("CASHIER", Capability.APPROVE_REFUNDS)).toBe(false);
  });

  it("throws from the single capability guard", () => {
    expect(() => requireCapability("OWNER", Capability.MANAGE_CATALOG)).not.toThrow();
    expect(() => requireCapability("CASHIER", Capability.MANAGE_CATALOG_PRICING)).toThrow(CapabilityDeniedError);
  });
});

describe("trusted execution context resolution", () => {
  const membership: AuthoritativeMembership = {
    id: membershipId,
    actorId,
    businessId,
    role: "MANAGER",
    isActive: true,
  };
  const location: AuthoritativeLocation = { id: locationId, businessId, isActive: true };

  const actorProvider = { getActorId: () => Promise.resolve(actorId) };

  function port(overrides: Partial<OrganizationAuthorizationPort> = {}): OrganizationAuthorizationPort {
    return {
      findMembership: () => Promise.resolve(membership),
      findLocation: () => Promise.resolve(location),
      ...overrides,
    };
  }

  it("returns only server-authoritative membership and location values", async () => {
    const resolver = new ExecutionContextResolver(port(), actorProvider);
    await expect(resolver.resolve({ businessId, locationId })).resolves.toEqual({
      actorId,
      businessId,
      locationId,
      membershipId,
      role: "MANAGER",
    });
  });

  it.each([
    ["missing business", { businessId: null, locationId }, "BUSINESS_REQUIRED"],
    ["missing location", { businessId, locationId: null }, "LOCATION_REQUIRED"],
  ] as const)("fails closed for %s", async (_label, request, code) => {
    await expect(new ExecutionContextResolver(port(), actorProvider).resolve(request)).rejects.toMatchObject({ code });
  });

  it("fails closed when the authenticated actor provider has no actor", async () => {
    const unauthenticated = { getActorId: () => Promise.resolve(null) };
    await expect(new ExecutionContextResolver(port(), unauthenticated).resolve({ businessId, locationId })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("fails closed when membership is missing or inactive", async () => {
    const missingMembership = new ExecutionContextResolver(
      port({ findMembership: () => Promise.resolve(null) }),
      actorProvider,
    );
    await expect(missingMembership.resolve({ businessId, locationId })).rejects.toMatchObject({
      code: "MEMBERSHIP_NOT_FOUND",
    });

    const inactiveMembership = new ExecutionContextResolver(
      port({ findMembership: () => Promise.resolve({ ...membership, isActive: false }) }),
      actorProvider,
    );
    await expect(inactiveMembership.resolve({ businessId, locationId })).rejects.toMatchObject({
      code: "MEMBERSHIP_INACTIVE",
    });
  });

  it("fails closed for foreign and inactive locations", async () => {
    const foreignLocation = new ExecutionContextResolver(
      port({ findLocation: () => Promise.resolve({ ...location, businessId: asBusinessId("55555555-5555-5555-5555-555555555555") }) }),
      actorProvider,
    );
    await expect(foreignLocation.resolve({ businessId, locationId })).rejects.toMatchObject({
      code: "LOCATION_BUSINESS_MISMATCH",
    });

    const inactiveLocation = new ExecutionContextResolver(
      port({ findLocation: () => Promise.resolve({ ...location, isActive: false }) }),
      actorProvider,
    );
    await expect(inactiveLocation.resolve({ businessId, locationId })).rejects.toMatchObject({
      code: "LOCATION_INACTIVE",
    });
  });

  it("does not accept a membership with a forged actor or business", async () => {
    const forgedMembership = new ExecutionContextResolver(
      port({ findMembership: () => Promise.resolve({ ...membership, actorId: asActorId("66666666-6666-6666-6666-666666666666") }) }),
      actorProvider,
    );
    await expect(forgedMembership.resolve({ businessId, locationId })).rejects.toMatchObject({
      code: "MEMBERSHIP_MISMATCH",
    });

    const forgedBusiness = new ExecutionContextResolver(
      port({ findMembership: () => Promise.resolve({ ...membership, businessId: asBusinessId("77777777-7777-7777-7777-777777777777") }) }),
      actorProvider,
    );
    await expect(forgedBusiness.resolve({ businessId, locationId })).rejects.toThrow(
      new ExecutionContextResolutionError("MEMBERSHIP_MISMATCH"),
    );
  });

  it("ignores forged actor and role values in a request body", async () => {
    const forgedBody = { businessId, locationId, actorId: asActorId("88888888-8888-8888-8888-888888888888"), role: "OWNER" };
    await expect(
      new ExecutionContextResolver(port(), actorProvider).resolve(forgedBody),
    ).resolves.toMatchObject({ actorId, role: "MANAGER" });
  });
});

function client(getUser: () => Promise<UserResponse>): RequestBoundSupabaseClient {
  const supabase = createClient("https://example.supabase.co", "publishable-key", {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  vi.spyOn(supabase.auth, "getUser").mockImplementation(getUser);
  return supabase;
}

describe("request-bound Supabase actor provider", () => {
  it("returns the authenticated user id", async () => {
    const provider = new SupabaseAuthenticatedActorProvider(
      client(() => Promise.resolve({
        data: { user: { id: actorId, app_metadata: {}, user_metadata: {}, aud: "authenticated", created_at: "2026-01-01T00:00:00Z" } },
        error: null,
      })),
    );
    await expect(provider.getActorId()).resolves.toBe(actorId);
  });

  it("fails closed for missing, failed, or throwing auth responses", async () => {
    await expect(
      new SupabaseAuthenticatedActorProvider(client(() => Promise.resolve(JSON.parse('{"data":{"user":null},"error":null}')))).getActorId(),
    ).resolves.toBeNull();
    await expect(
      new SupabaseAuthenticatedActorProvider(client(() => Promise.resolve({ data: { user: null }, error: new AuthError("auth failed") }))).getActorId(),
    ).resolves.toBeNull();
    await expect(
      new SupabaseAuthenticatedActorProvider(client(() => Promise.reject(new Error("auth failed")))).getActorId(),
    ).resolves.toBeNull();
  });
});

describe("transactional execution context resolution", () => {
  it("uses the verified request actor inside an actor-scoped transaction and ignores forged body authority", async () => {
    let scopedActor: string | undefined;
    const transaction: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, work) => work(transaction) };
    const transactions: TransactionManager = {
      withinTransaction: (work) => work(transaction),
      withinActorTransaction: (actor, work) => {
        scopedActor = actor;
        return work(transaction);
      },
    };
    const authorization: OrganizationAuthorizationPort = {
      findMembership: () => Promise.resolve({ id: membershipId, actorId, businessId, role: "OWNER", isActive: true }),
      findLocation: () => Promise.resolve({ id: locationId, businessId, isActive: true }),
    };
    const repositories: OrganizationAuthorizationPortFactory = { forTransaction: () => authorization };
    const resolver = new TransactionalExecutionContextResolver({ getActorId: () => Promise.resolve(actorId) }, transactions, repositories);

    const forgedRequest = {
      businessId,
      locationId,
      actorId: asActorId("88888888-8888-8888-8888-888888888888"),
      role: "CASHIER",
    };
    const result = await resolver.resolve(forgedRequest);

    expect(scopedActor).toBe(actorId);
    expect(result).toEqual({ actorId, businessId, locationId, membershipId, role: "OWNER" });
  });
});
