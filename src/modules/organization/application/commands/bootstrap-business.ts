import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { ActorId, BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import type { AuthenticatedActorProvider, OrganizationAuthorizationPort } from "../execution-context";
import type { Business, BusinessMembership, Location } from "../../domain/entities";

export interface BootstrapBusinessCommand {
  readonly businessName: string;
  readonly locationName: string;
}

export interface OrganizationBootstrapRepository extends OrganizationAuthorizationPort {
  createBusiness(name: string, actorId: ActorId): Promise<Business>;
  createOwnerMembership(businessId: BusinessId, actorId: ActorId): Promise<BusinessMembership>;
  createActiveLocation(businessId: BusinessId, name: string): Promise<Location>;
}

export interface OrganizationBootstrapRepositoryFactory {
  forTransaction(context: TransactionContext): OrganizationBootstrapRepository;
}

export interface BootstrapBusinessResult {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly executionContext: ExecutionContext;
}

export class BootstrapBusinessValidationError extends Error {
  constructor(readonly field: "businessName" | "locationName") {
    super(`${field} must not be blank`);
    this.name = "BootstrapBusinessValidationError";
  }
}

export class BootstrapBusinessUnauthenticatedError extends Error {
  constructor() {
    super("An authenticated actor is required to bootstrap a Business");
    this.name = "BootstrapBusinessUnauthenticatedError";
  }
}

/**
 * The use case owns the transaction boundary. The repository receives the
 * caller-owned transaction through the factory and cannot commit independently.
 */
export class BootstrapBusiness {
  constructor(
    private readonly authenticatedActor: AuthenticatedActorProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: OrganizationBootstrapRepositoryFactory,
  ) {}

  async execute(command: BootstrapBusinessCommand): Promise<BootstrapBusinessResult> {
    const businessName = normalizeName(command.businessName, "businessName");
    const locationName = normalizeName(command.locationName, "locationName");
    const actorId = await this.authenticatedActor.getActorId();
    if (!actorId) throw new BootstrapBusinessUnauthenticatedError();

    return this.transactions.withinActorTransaction(actorId, async (transaction) => {
      const repository = this.repositories.forTransaction(transaction);
      const business = await repository.createBusiness(businessName, actorId);
      await repository.createOwnerMembership(business.id, actorId);
      const location = await repository.createActiveLocation(business.id, locationName);
      const membership = await repository.findMembership(actorId, business.id);
      if (!membership || !membership.isActive || membership.actorId !== actorId || membership.businessId !== business.id) {
        throw new Error("Bootstrap Business Owner membership could not be resolved under actor-scoped authorization");
      }
      const activeLocation = await repository.findLocation(business.id, location.id);
      if (!activeLocation || !activeLocation.isActive || activeLocation.businessId !== business.id) {
        throw new Error("Bootstrap Business active Location could not be resolved under actor-scoped authorization");
      }
      const executionContext: ExecutionContext = {
        actorId: membership.actorId,
        businessId: membership.businessId,
        locationId: activeLocation.id,
        membershipId: membership.id,
        role: membership.role,
      };
      return { businessId: business.id, locationId: location.id, executionContext };
    });
  }
}

function normalizeName(value: string, field: "businessName" | "locationName"): string {
  const normalized = value.trim();
  if (!normalized) throw new BootstrapBusinessValidationError(field);
  return normalized;
}

export function createBootstrapBusiness(
  authenticatedActor: AuthenticatedActorProvider,
  transactions: TransactionManager,
  repositories: OrganizationBootstrapRepositoryFactory,
): BootstrapBusiness {
  return new BootstrapBusiness(authenticatedActor, transactions, repositories);
}
