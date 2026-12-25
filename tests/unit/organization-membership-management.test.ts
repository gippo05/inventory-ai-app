import { describe, expect, it } from "vitest";

import {
  AddBusinessMembership,
  ChangeBusinessMembership,
  DeactivateBusinessMembership,
  ListBusinessMemberships,
  MembershipManagementError,
  MembershipRepositoryError,
  canManageMembershipRole,
  type BusinessMembership,
  type MembershipManagementRepository,
} from "../../src/modules/organization";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import {
  asActorId,
  asBusinessId,
  asLocationId,
  asMembershipId,
} from "../../src/shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";

const actorId = asActorId("11111111-1111-4111-8111-111111111111");
const businessId = asBusinessId("22222222-2222-4222-8222-222222222222");
const ownerMembershipId = asMembershipId("33333333-3333-4333-8333-333333333333");
const managerId = asActorId("44444444-4444-4444-8444-444444444444");
const managerMembershipId = asMembershipId("55555555-5555-4555-8555-555555555555");
const cashierId = asActorId("66666666-6666-4666-8666-666666666666");
const cashierMembershipId = asMembershipId("77777777-7777-4777-8777-777777777777");

const ownerContext: ExecutionContext = {
  actorId,
  businessId,
  locationId: asLocationId("88888888-8888-4888-8888-888888888888"),
  membershipId: ownerMembershipId,
  role: "OWNER",
};

const owner: BusinessMembership = {
  id: ownerMembershipId,
  businessId,
  actorId,
  role: "OWNER",
  isActive: true,
};
const manager: BusinessMembership = {
  id: managerMembershipId,
  businessId,
  actorId: managerId,
  role: "MANAGER",
  isActive: true,
};
const cashier: BusinessMembership = {
  id: cashierMembershipId,
  businessId,
  actorId: cashierId,
  role: "CASHIER",
  isActive: true,
};

function transaction(): TransactionContext {
  const tx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, work) => work(tx) };
  return tx;
}

class RecordingTransactions implements TransactionManager {
  readonly actors: string[] = [];
  withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
    return work(transaction());
  }
  withinActorTransaction<T>(targetActor: typeof actorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
    this.actors.push(targetActor);
    return work(transaction());
  }
}

function repository(overrides: Partial<MembershipManagementRepository> = {}): MembershipManagementRepository {
  return {
    findActorMembership: () => Promise.resolve(owner),
    findMembershipById: (_tenant, membershipId) =>
      Promise.resolve([owner, manager, cashier].find((entry) => entry.id === membershipId) ?? null),
    listMemberships: () => Promise.resolve([owner, manager, cashier]),
    addMembership: (tenant, target, role) => Promise.resolve({
      id: asMembershipId("99999999-9999-4999-8999-999999999999"),
      businessId: tenant,
      actorId: target,
      role,
      isActive: true,
    }),
    updateMembership: (_tenant, membershipId, changes) => {
      const current = [manager, cashier].find((entry) => entry.id === membershipId);
      return Promise.resolve(current ? { ...current, ...changes } : null);
    },
    ...overrides,
  };
}

function dependencies(
  repo: MembershipManagementRepository,
  context: ExecutionContext | null = ownerContext,
) {
  const transactions = new RecordingTransactions();
  return {
    transactions,
    value: {
      executionContexts: { getExecutionContext: () => Promise.resolve(context) },
      transactions,
      repositories: { forTransaction: () => repo },
    },
  };
}

describe("Organization membership management", () => {
  it("centralizes the exact Owner/Manager/Cashier target-role matrix", () => {
    expect(canManageMembershipRole("OWNER", "OWNER")).toBe(false);
    expect(canManageMembershipRole("OWNER", "MANAGER")).toBe(true);
    expect(canManageMembershipRole("OWNER", "CASHIER")).toBe(true);
    expect(canManageMembershipRole("MANAGER", "OWNER")).toBe(false);
    expect(canManageMembershipRole("MANAGER", "MANAGER")).toBe(false);
    expect(canManageMembershipRole("MANAGER", "CASHIER")).toBe(true);
    expect(canManageMembershipRole("CASHIER", "CASHIER")).toBe(false);
  });

  it("lists all memberships for Owner but only Cashiers for Manager", async () => {
    const ownerSetup = dependencies(repository());
    await expect(new ListBusinessMemberships(ownerSetup.value).execute()).resolves.toEqual([owner, manager, cashier]);
    expect(ownerSetup.transactions.actors).toEqual([actorId]);

    const managerContext: ExecutionContext = {
      ...ownerContext,
      actorId: managerId,
      membershipId: managerMembershipId,
      role: "MANAGER",
    };
    const managerSetup = dependencies(repository({ findActorMembership: () => Promise.resolve(manager) }), managerContext);
    await expect(new ListBusinessMemberships(managerSetup.value).execute()).resolves.toEqual([cashier]);
  });

  it("denies Cashier listing and a forged trusted-context role", async () => {
    const cashierContext: ExecutionContext = {
      ...ownerContext,
      actorId: cashierId,
      membershipId: cashierMembershipId,
      role: "CASHIER",
    };
    await expect(new ListBusinessMemberships(
      dependencies(repository({ findActorMembership: () => Promise.resolve(cashier) }), cashierContext).value,
    ).execute()).rejects.toEqual(new MembershipManagementError("NOT_AUTHORIZED"));

    const forged = { ...ownerContext, actorId: managerId, membershipId: managerMembershipId };
    await expect(new AddBusinessMembership(
      dependencies(repository({ findActorMembership: () => Promise.resolve(manager) }), forged).value,
    ).execute({ targetActorId: cashierId, role: "MANAGER" }))
      .rejects.toEqual(new MembershipManagementError("NOT_AUTHORIZED"));
  });

  it("allows Owner to add Manager and Manager to add Cashier only", async () => {
    const ownerSetup = dependencies(repository());
    await expect(new AddBusinessMembership(ownerSetup.value).execute({ targetActorId: managerId, role: "MANAGER" }))
      .resolves.toMatchObject({ actorId: managerId, role: "MANAGER", isActive: true });

    const managerContext: ExecutionContext = { ...ownerContext, actorId: managerId, membershipId: managerMembershipId, role: "MANAGER" };
    const managerSetup = dependencies(repository({ findActorMembership: () => Promise.resolve(manager) }), managerContext);
    await expect(new AddBusinessMembership(managerSetup.value).execute({ targetActorId: cashierId, role: "CASHIER" }))
      .resolves.toMatchObject({ actorId: cashierId, role: "CASHIER" });
    await expect(new AddBusinessMembership(managerSetup.value).execute({ targetActorId: cashierId, role: "MANAGER" }))
      .rejects.toEqual(new MembershipManagementError("NOT_AUTHORIZED"));
  });

  it("keeps OWNER immutable and validates commands before persistence", async () => {
    const setup = dependencies(repository());
    await expect(new AddBusinessMembership(setup.value).execute({ targetActorId: managerId, role: "OWNER" }))
      .rejects.toEqual(new MembershipManagementError("OWNER_IMMUTABLE"));
    await expect(new ChangeBusinessMembership(setup.value).execute({ membershipId: ownerMembershipId, isActive: false }))
      .rejects.toEqual(new MembershipManagementError("OWNER_IMMUTABLE"));
    await expect(new ChangeBusinessMembership(setup.value).execute({ membershipId: managerMembershipId }))
      .rejects.toEqual(new MembershipManagementError("NO_CHANGES_REQUESTED"));
    await expect(new ChangeBusinessMembership(setup.value).execute({
      membershipId: managerMembershipId,
      isActive: JSON.parse('"yes"'),
    })).rejects.toEqual(new MembershipManagementError("INVALID_ACTIVATION"));
    await expect(new AddBusinessMembership(setup.value).execute({ targetActorId: asActorId("bad"), role: "CASHIER" }))
      .rejects.toEqual(new MembershipManagementError("INVALID_TARGET_ACTOR_ID"));
  });

  it("changes or deactivates only allowed targets", async () => {
    const setup = dependencies(repository());
    await expect(new ChangeBusinessMembership(setup.value).execute({
      membershipId: managerMembershipId,
      role: "CASHIER",
      isActive: false,
    })).resolves.toMatchObject({ role: "CASHIER", isActive: false });
    await expect(new DeactivateBusinessMembership(setup.value).execute({ membershipId: cashierMembershipId }))
      .resolves.toMatchObject({ role: "CASHIER", isActive: false });
  });

  it("maps conflicts, missing users, and unknown persistence failures without leaking driver errors", async () => {
    for (const [repositoryCode, applicationCode] of [
      ["CONFLICT", "MEMBERSHIP_CONFLICT"],
      ["TARGET_USER_NOT_FOUND", "TARGET_USER_NOT_FOUND"],
      ["UNKNOWN", "PERSISTENCE_FAILED"],
    ] as const) {
      const setup = dependencies(repository({
        addMembership: () => Promise.reject(new MembershipRepositoryError(repositoryCode)),
      }));
      await expect(new AddBusinessMembership(setup.value).execute({ targetActorId: managerId, role: "MANAGER" }))
        .rejects.toEqual(new MembershipManagementError(applicationCode));
    }
  });

  it("fails closed for unauthenticated or stale/inactive contexts", async () => {
    await expect(new ListBusinessMemberships(dependencies(repository(), null).value).execute())
      .rejects.toEqual(new MembershipManagementError("UNAUTHENTICATED"));
    await expect(new AddBusinessMembership(dependencies(repository({
      findActorMembership: () => Promise.resolve({ ...owner, isActive: false }),
    })).value).execute({ targetActorId: cashierId, role: "CASHIER" }))
      .rejects.toEqual(new MembershipManagementError("NOT_AUTHORIZED"));
  });

  it("maps a request-context provider failure without leaking it", async () => {
    const setup = dependencies(repository());
    setup.value.executionContexts.getExecutionContext = () => Promise.reject(new Error("sensitive provider detail"));
    await expect(new ListBusinessMemberships(setup.value).execute())
      .rejects.toEqual(new MembershipManagementError("PERSISTENCE_FAILED"));
  });
});
