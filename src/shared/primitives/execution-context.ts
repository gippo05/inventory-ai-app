import type { ActorId, BusinessId, LocationId, MembershipId } from "./identifiers";
import type { OrganizationRole } from "./organization-role";

export interface ExecutionContext {
  readonly actorId: ActorId;
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly membershipId: MembershipId;
  readonly role: OrganizationRole;
}
