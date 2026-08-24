import type { BusinessId, LocationId, MembershipId, ActorId } from "../../../shared/primitives/identifiers";
import type { OrganizationRole } from "../../../shared/primitives/organization-role";

export interface Business {
  readonly id: BusinessId;
  readonly name: string;
  readonly createdBy: ActorId;
}

export interface Location {
  readonly id: LocationId;
  readonly businessId: BusinessId;
  readonly name: string;
  readonly isActive: boolean;
}

export interface BusinessMembership {
  readonly id: MembershipId;
  readonly businessId: BusinessId;
  readonly actorId: ActorId;
  readonly role: OrganizationRole;
  readonly isActive: boolean;
}
