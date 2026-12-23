import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { ActorId, BusinessId, MembershipId } from "../../../shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../../shared/primitives/transaction";
import { isOrganizationRole, type OrganizationRole } from "../../../shared/primitives/organization-role";
import { Capability, canManageMembershipRole, hasCapability } from "../domain/authorization";
import type { BusinessMembership } from "../domain/entities";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface MembershipExecutionContextProvider {
  /** Must come from request-bound Auth plus authoritative Organization data. */
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export interface AddBusinessMembershipCommand {
  readonly targetActorId: ActorId;
  readonly role: OrganizationRole;
}

export interface ChangeBusinessMembershipCommand {
  readonly membershipId: MembershipId;
  readonly role?: OrganizationRole;
  readonly isActive?: boolean;
}

export interface DeactivateBusinessMembershipCommand {
  readonly membershipId: MembershipId;
}

export type MembershipManagementErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "INVALID_TARGET_ACTOR_ID"
  | "INVALID_MEMBERSHIP_ID"
  | "INVALID_ROLE"
  | "INVALID_ACTIVATION"
  | "NO_CHANGES_REQUESTED"
  | "OWNER_IMMUTABLE"
  | "MEMBERSHIP_NOT_FOUND"
  | "MEMBERSHIP_CONFLICT"
  | "TARGET_USER_NOT_FOUND"
  | "PERSISTENCE_FAILED";

export class MembershipManagementError extends Error {
  constructor(readonly code: MembershipManagementErrorCode) {
    super(`Membership management failed: ${code}`);
    this.name = "MembershipManagementError";
  }
}

export type MembershipRepositoryErrorCode =
  | "CONFLICT"
  | "TARGET_USER_NOT_FOUND"
  | "UNKNOWN";

/** Infrastructure-safe failure vocabulary; raw driver errors never cross it. */
export class MembershipRepositoryError extends Error {
  constructor(readonly code: MembershipRepositoryErrorCode) {
    super(`Membership repository operation failed: ${code}`);
    this.name = "MembershipRepositoryError";
  }
}

export interface MembershipManagementRepository {
  findMembershipById(businessId: BusinessId, membershipId: MembershipId): Promise<BusinessMembership | null>;
  findActorMembership(businessId: BusinessId, actorId: ActorId): Promise<BusinessMembership | null>;
  listMemberships(businessId: BusinessId): Promise<readonly BusinessMembership[]>;
  addMembership(
    businessId: BusinessId,
    targetActorId: ActorId,
    role: Exclude<OrganizationRole, "OWNER">,
  ): Promise<BusinessMembership>;
  updateMembership(
    businessId: BusinessId,
    membershipId: MembershipId,
    changes: { readonly role?: Exclude<OrganizationRole, "OWNER">; readonly isActive?: boolean },
  ): Promise<BusinessMembership | null>;
}

export interface MembershipManagementRepositoryFactory {
  forTransaction(context: TransactionContext): MembershipManagementRepository;
}

interface MembershipDependencies {
  readonly executionContexts: MembershipExecutionContextProvider;
  readonly transactions: TransactionManager;
  readonly repositories: MembershipManagementRepositoryFactory;
}

async function resolveContext(provider: MembershipExecutionContextProvider): Promise<ExecutionContext> {
  const context = await provider.getExecutionContext();
  if (!context) throw new MembershipManagementError("UNAUTHENTICATED");
  return context;
}

async function resolveAuthoritativeActor(
  repository: MembershipManagementRepository,
  context: ExecutionContext,
): Promise<BusinessMembership> {
  const actor = await repository.findActorMembership(context.businessId, context.actorId);
  if (
    !actor
    || !actor.isActive
    || actor.id !== context.membershipId
    || actor.businessId !== context.businessId
    || actor.actorId !== context.actorId
    || actor.role !== context.role
  ) {
    throw new MembershipManagementError("NOT_AUTHORIZED");
  }
  return actor;
}

function validateMembershipId(value: MembershipId): void {
  if (!UUID_PATTERN.test(value)) throw new MembershipManagementError("INVALID_MEMBERSHIP_ID");
}

function validateTargetActorId(value: ActorId): void {
  if (!UUID_PATTERN.test(value)) throw new MembershipManagementError("INVALID_TARGET_ACTOR_ID");
}

function validateManagedRole(value: OrganizationRole): asserts value is Exclude<OrganizationRole, "OWNER"> {
  if (!isOrganizationRole(value)) throw new MembershipManagementError("INVALID_ROLE");
  if (value === "OWNER") throw new MembershipManagementError("OWNER_IMMUTABLE");
}

function requireCanManage(actorRole: OrganizationRole, targetRole: OrganizationRole): void {
  if (!canManageMembershipRole(actorRole, targetRole)) {
    throw new MembershipManagementError(targetRole === "OWNER" ? "OWNER_IMMUTABLE" : "NOT_AUTHORIZED");
  }
}

function mapFailure(error: unknown): never {
  if (error instanceof MembershipManagementError) throw error;
  if (error instanceof MembershipRepositoryError) {
    if (error.code === "CONFLICT") throw new MembershipManagementError("MEMBERSHIP_CONFLICT");
    if (error.code === "TARGET_USER_NOT_FOUND") throw new MembershipManagementError("TARGET_USER_NOT_FOUND");
  }
  throw new MembershipManagementError("PERSISTENCE_FAILED");
}

export class ListBusinessMemberships {
  constructor(private readonly dependencies: MembershipDependencies) {}

  async execute(): Promise<readonly BusinessMembership[]> {
    try {
      const context = await resolveContext(this.dependencies.executionContexts);
      return await this.dependencies.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        const repository = this.dependencies.repositories.forTransaction(transaction);
        const actor = await resolveAuthoritativeActor(repository, context);
        const canManageAll = hasCapability(actor.role, Capability.MANAGE_MEMBERSHIPS);
        const canManageCashiers = hasCapability(actor.role, Capability.MANAGE_CASHIERS);
        if (!canManageAll && !canManageCashiers) throw new MembershipManagementError("NOT_AUTHORIZED");
        const memberships = await repository.listMemberships(context.businessId);
        return canManageAll
          ? memberships
          : memberships.filter((membership) => membership.role === "CASHIER");
      });
    } catch (error) {
      return mapFailure(error);
    }
  }
}

export class AddBusinessMembership {
  constructor(private readonly dependencies: MembershipDependencies) {}

  async execute(command: AddBusinessMembershipCommand): Promise<BusinessMembership> {
    validateTargetActorId(command.targetActorId);
    const role = command.role;
    validateManagedRole(role);
    try {
      const context = await resolveContext(this.dependencies.executionContexts);
      return await this.dependencies.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        const repository = this.dependencies.repositories.forTransaction(transaction);
        const actor = await resolveAuthoritativeActor(repository, context);
        requireCanManage(actor.role, role);
        return repository.addMembership(context.businessId, command.targetActorId, role);
      });
    } catch (error) {
      return mapFailure(error);
    }
  }
}

interface MembershipChanges {
  role?: Exclude<OrganizationRole, "OWNER">;
  isActive?: boolean;
}

export class ChangeBusinessMembership {
  constructor(private readonly dependencies: MembershipDependencies) {}

  async execute(command: ChangeBusinessMembershipCommand): Promise<BusinessMembership> {
    validateMembershipId(command.membershipId);
    if (command.role === undefined && command.isActive === undefined) {
      throw new MembershipManagementError("NO_CHANGES_REQUESTED");
    }
    const role = command.role;
    if (role !== undefined) validateManagedRole(role);
    if (command.isActive !== undefined && typeof command.isActive !== "boolean") {
      throw new MembershipManagementError("INVALID_ACTIVATION");
    }
    try {
      const context = await resolveContext(this.dependencies.executionContexts);
      return await this.dependencies.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        const repository = this.dependencies.repositories.forTransaction(transaction);
        const actor = await resolveAuthoritativeActor(repository, context);
        const target = await repository.findMembershipById(context.businessId, command.membershipId);
        if (!target) throw new MembershipManagementError("MEMBERSHIP_NOT_FOUND");
        if (target.role === "OWNER") throw new MembershipManagementError("OWNER_IMMUTABLE");
        requireCanManage(actor.role, target.role);
        if (role !== undefined) requireCanManage(actor.role, role);
        const changes: MembershipChanges = {};
        if (role !== undefined) changes.role = role;
        if (command.isActive !== undefined) changes.isActive = command.isActive;
        const updated = await repository.updateMembership(context.businessId, command.membershipId, changes);
        if (!updated) throw new MembershipManagementError("MEMBERSHIP_NOT_FOUND");
        return updated;
      });
    } catch (error) {
      return mapFailure(error);
    }
  }
}

export class DeactivateBusinessMembership {
  constructor(private readonly dependencies: MembershipDependencies) {}

  async execute(command: DeactivateBusinessMembershipCommand): Promise<BusinessMembership> {
    return await new ChangeBusinessMembership(this.dependencies).execute({
      membershipId: command.membershipId,
      isActive: false,
    });
  }
}
