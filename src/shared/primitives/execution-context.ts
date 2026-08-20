import type { BusinessId, LocationId, UserId } from "./identifiers";

export interface ExecutionContext {
  readonly businessId: BusinessId;
  readonly userId: UserId;
  readonly locationId?: LocationId;
}
