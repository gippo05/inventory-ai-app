import { describe, expect, it } from "vitest";

import {
  BootstrapBusiness,
  BootstrapBusinessUnauthenticatedError,
  BootstrapBusinessValidationError,
  type OrganizationBootstrapRepository,
} from "../../src/modules/organization";
import type { Business, BusinessMembership, Location } from "../../src/modules/organization";
import type { AuthenticatedActorProvider } from "../../src/modules/organization";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";

const actorId = asActorId("11111111-1111-1111-1111-111111111111");
const businessId = asBusinessId("22222222-2222-2222-2222-222222222222");
const locationId = asLocationId("33333333-3333-3333-3333-333333333333");
const membershipId = asMembershipId("44444444-4444-4444-4444-444444444444");

function context(): TransactionContext {
  const tx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, work) => work(tx) };
  return tx;
}

class FakeTransactionManager implements TransactionManager {
  actorCalls: string[] = [];
  async withinTransaction<T>(work: (transaction: TransactionContext) => Promise<T>): Promise<T> {
    return await work(context());
  }
  async withinActorTransaction<T>(actor: typeof actorId, work: (transaction: TransactionContext) => Promise<T>): Promise<T> {
    this.actorCalls.push(actor);
    return await work(context());
  }
}

function repository(calls: string[], overrides: Partial<OrganizationBootstrapRepository> = {}): OrganizationBootstrapRepository {
  const business: Business = { id: businessId, name: "Acme", createdBy: actorId };
  const membership: BusinessMembership = { id: membershipId, businessId, actorId, role: "OWNER", isActive: true };
  const location: Location = { id: locationId, businessId, name: "Main", isActive: true };
  return {
    createBusiness: (name, creator) => { calls.push(`business:${name}:${creator}`); return Promise.resolve(business); },
    createOwnerMembership: (tenant, creator) => { calls.push(`membership:${tenant}:${creator}`); return Promise.resolve(membership); },
    createActiveLocation: (tenant, name) => { calls.push(`location:${tenant}:${name}`); return Promise.resolve(location); },
    findMembership: (creator, tenant) => { calls.push(`find-membership:${creator}:${tenant}`); return Promise.resolve(membership); },
    findLocation: (tenant, locationKey) => { calls.push(`find-location:${tenant}:${locationKey}`); return Promise.resolve(location); },
    ...overrides,
  };
}

function actorProvider(actor: typeof actorId | null): AuthenticatedActorProvider {
  return { getActorId: () => Promise.resolve(actor) };
}

describe("BootstrapBusiness", () => {
  it("validates names before authentication or transaction work", async () => {
    const transactions = new FakeTransactionManager();
    const calls: string[] = [];
    const useCase = new BootstrapBusiness(actorProvider(actorId), transactions, {
      forTransaction: () => repository(calls),
    });

    await expect(useCase.execute({ businessName: "  ", locationName: "Main" })).rejects.toBeInstanceOf(BootstrapBusinessValidationError);
    await expect(useCase.execute({ businessName: "Acme", locationName: "\t" })).rejects.toBeInstanceOf(BootstrapBusinessValidationError);
    expect(transactions.actorCalls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("fails closed when request-bound authentication has no actor", async () => {
    const transactions = new FakeTransactionManager();
    const useCase = new BootstrapBusiness(actorProvider(null), transactions, { forTransaction: () => repository([]) });
    await expect(useCase.execute({ businessName: "Acme", locationName: "Main" })).rejects.toBeInstanceOf(BootstrapBusinessUnauthenticatedError);
    expect(transactions.actorCalls).toEqual([]);
  });

  it("uses only verified actor identity and returns the repository-authoritative Owner context", async () => {
    const transactions = new FakeTransactionManager();
    const calls: string[] = [];
    const useCase = new BootstrapBusiness(actorProvider(actorId), transactions, { forTransaction: () => repository(calls) });

    const forgedCommand = {
      businessName: "  Acme  ", locationName: "  Main  ",
      actorId: asActorId("99999999-9999-9999-9999-999999999999"), role: "CASHIER",
    };
    const result = await useCase.execute(forgedCommand);

    expect(transactions.actorCalls).toEqual([actorId]);
    expect(calls).toEqual([
      `business:Acme:${actorId}`,
      `membership:${businessId}:${actorId}`,
      `location:${businessId}:Main`,
      `find-membership:${actorId}:${businessId}`,
      `find-location:${businessId}:${locationId}`,
    ]);
    expect(result).toEqual({
      businessId,
      locationId,
      executionContext: { actorId, businessId, locationId, membershipId, role: "OWNER" },
    });
  });

  it("propagates a mid-bootstrap failure so the transaction manager can roll back all writes", async () => {
    const transactions = new FakeTransactionManager();
    const calls: string[] = [];
    const base = repository(calls);
    const useCase = new BootstrapBusiness(actorProvider(actorId), transactions, {
      forTransaction: () => ({ ...base, createActiveLocation: () => { calls.push("location"); return Promise.reject(new Error("intentional bootstrap failure")); } }),
    });

    await expect(useCase.execute({ businessName: "Acme", locationName: "Main" })).rejects.toThrow("intentional bootstrap failure");
    expect(calls).toEqual([`business:Acme:${actorId}`, `membership:${businessId}:${actorId}`, "location"]);
  });
});
