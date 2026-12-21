export {
  Capability,
  CapabilityDeniedError,
  capabilitiesForRole,
  hasCapability,
  canManageMembershipRole,
  requireCapability,
  type Capability as CapabilityName,
  type Role,
} from "./domain/authorization";
export type { Business, BusinessMembership, Location } from "./domain/entities";
export {
  ExecutionContextResolutionError,
  TransactionalExecutionContextResolver,
  createTransactionalExecutionContextResolver,
  type AuthenticatedActorProvider,
  type AuthoritativeLocation,
  type AuthoritativeMembership,
  type ExecutionContextResolutionCode,
  type OrganizationAuthorizationPortFactory,
  type ResolveExecutionContextRequest,
} from "./application/execution-context";
export {
  SupabaseAuthenticatedActorProvider,
  createSupabaseAuthenticatedActorProvider,
  type RequestBoundSupabaseClient,
} from "./infrastructure/supabase-authenticated-actor-provider";
export {
  composeVerifiedRequestSession,
  createVerifiedRequestSession,
  withVerifiedRequestSession,
  type BorrowedRequestSession,
  type VerifiedRequestSelection,
  type VerifiedRequestSession,
  type VerifiedRequestSessionFactory,
  type VerifiedRequestSessionResources,
} from "./infrastructure/verified-request-session";
export {
  BootstrapBusiness,
  BootstrapBusinessUnauthenticatedError,
  BootstrapBusinessValidationError,
  createBootstrapBusiness,
  type BootstrapBusinessCommand,
  type BootstrapBusinessResult,
  type OrganizationBootstrapRepository,
  type OrganizationBootstrapRepositoryFactory,
} from "./application/commands/bootstrap-business";
export {
  AddBusinessMembership,
  ChangeBusinessMembership,
  DeactivateBusinessMembership,
  ListBusinessMemberships,
  MembershipManagementError,
  MembershipRepositoryError,
  type AddBusinessMembershipCommand,
  type ChangeBusinessMembershipCommand,
  type DeactivateBusinessMembershipCommand,
  type MembershipExecutionContextProvider,
  type MembershipManagementErrorCode,
  type MembershipManagementRepository,
  type MembershipManagementRepositoryFactory,
} from "./application/membership-management";
export {
  DrizzleOrganizationRepository,
  DrizzleOrganizationRepositoryFactory,
  createDrizzleOrganizationRepositoryFactory,
} from "./infrastructure/drizzle-organization-repository";
export { ORGANIZATION_ROLES, isOrganizationRole, type OrganizationRole } from "../../shared/primitives/organization-role";
