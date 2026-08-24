import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { ActorId, BusinessId, LocationId, MembershipId } from "../../../shared/primitives/identifiers";
import type { OrganizationRole } from "../../../shared/primitives/organization-role";
import type { TransactionContext, TransactionManager } from "../../../shared/primitives/transaction";

export interface ResolveExecutionContextRequest {
  readonly businessId: BusinessId | null | undefined;
  readonly locationId: LocationId | null | undefined;
}

/** Resolves identity from the request-bound authentication session. A caller
 * cannot supply actor, membership, or role authority in the request body. */
export interface AuthenticatedActorProvider {
  getActorId(): Promise<ActorId | null>;
}

export interface AuthoritativeMembership {
  readonly id: MembershipId;
  readonly actorId: ActorId;
  readonly businessId: BusinessId;
  readonly role: OrganizationRole;
  readonly isActive: boolean;
}

export interface AuthoritativeLocation {
  readonly id: LocationId;
  readonly businessId: BusinessId;
  readonly isActive: boolean;
}

/** Organization-owned persistence boundary. Implementations must query the
 * authenticated actor and server-side records; request role/id values are not
 * accepted as authority. */
export interface OrganizationAuthorizationPort {
  findMembership(actorId: ActorId, businessId: BusinessId): Promise<AuthoritativeMembership | null>;
  findLocation(businessId: BusinessId, locationId: LocationId): Promise<AuthoritativeLocation | null>;
}

/**
 * Infrastructure supplies one repository instance per caller-owned
 * transaction. The application layer sees only this provider-free contract.
 */
export interface OrganizationAuthorizationPortFactory {
  forTransaction(context: TransactionContext): OrganizationAuthorizationPort;
}

export type ExecutionContextResolutionCode =
  | "UNAUTHENTICATED"
  | "BUSINESS_REQUIRED"
  | "LOCATION_REQUIRED"
  | "MEMBERSHIP_NOT_FOUND"
  | "MEMBERSHIP_INACTIVE"
  | "MEMBERSHIP_MISMATCH"
  | "LOCATION_NOT_FOUND"
  | "LOCATION_INACTIVE"
  | "LOCATION_BUSINESS_MISMATCH";

export class ExecutionContextResolutionError extends Error {
  constructor(readonly code: ExecutionContextResolutionCode) {
    super(`Unable to resolve trusted execution context: ${code}`);
    this.name = "ExecutionContextResolutionError";
  }
}

export class ExecutionContextResolver {
  constructor(
    private readonly authorization: OrganizationAuthorizationPort,
    private readonly authenticatedActor: AuthenticatedActorProvider,
  ) {}

  async resolve(request: ResolveExecutionContextRequest): Promise<ExecutionContext> {
    const actorId = await this.authenticatedActor.getActorId();
    if (!actorId) throw new ExecutionContextResolutionError("UNAUTHENTICATED");
    if (!request.businessId) throw new ExecutionContextResolutionError("BUSINESS_REQUIRED");
    if (!request.locationId) throw new ExecutionContextResolutionError("LOCATION_REQUIRED");

    const membership = await this.authorization.findMembership(actorId, request.businessId);
    if (!membership) throw new ExecutionContextResolutionError("MEMBERSHIP_NOT_FOUND");
    if (!membership.isActive) throw new ExecutionContextResolutionError("MEMBERSHIP_INACTIVE");
    if (membership.actorId !== actorId || membership.businessId !== request.businessId) {
      throw new ExecutionContextResolutionError("MEMBERSHIP_MISMATCH");
    }

    const location = await this.authorization.findLocation(request.businessId, request.locationId);
    if (!location) throw new ExecutionContextResolutionError("LOCATION_NOT_FOUND");
    if (!location.isActive) throw new ExecutionContextResolutionError("LOCATION_INACTIVE");
    if (location.id !== request.locationId || location.businessId !== request.businessId) {
      throw new ExecutionContextResolutionError("LOCATION_BUSINESS_MISMATCH");
    }

    return {
      actorId: membership.actorId,
      businessId: membership.businessId,
      locationId: location.id,
      membershipId: membership.id,
      role: membership.role,
    };
  }
}

/**
 * Production resolver that binds every authorization read to one actor-scoped
 * transaction. It exposes no actor override; the actor is always request auth.
 */
export class TransactionalExecutionContextResolver {
  constructor(
    private readonly authenticatedActor: AuthenticatedActorProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: OrganizationAuthorizationPortFactory,
  ) {}

  async resolve(request: ResolveExecutionContextRequest): Promise<ExecutionContext> {
    const actorId = await this.authenticatedActor.getActorId();
    if (!actorId) throw new ExecutionContextResolutionError("UNAUTHENTICATED");
    return this.transactions.withinActorTransaction(actorId, async (transaction) => {
      const repository = this.repositories.forTransaction(transaction);
      // The request actor is captured after verified authentication; no
      // command/body actor can replace it inside the transaction.
      return new ExecutionContextResolver(repository, { getActorId: async () => actorId }).resolve(request);
    });
  }
}

export function createExecutionContextResolver(
  authorization: OrganizationAuthorizationPort,
  authenticatedActor: AuthenticatedActorProvider,
): ExecutionContextResolver {
  return new ExecutionContextResolver(authorization, authenticatedActor);
}

export function createTransactionalExecutionContextResolver(
  authenticatedActor: AuthenticatedActorProvider,
  transactions: TransactionManager,
  repositories: OrganizationAuthorizationPortFactory,
): TransactionalExecutionContextResolver {
  return new TransactionalExecutionContextResolver(authenticatedActor, transactions, repositories);
}
