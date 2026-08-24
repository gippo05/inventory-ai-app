export type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type BusinessId = Brand<string, "BusinessId">;
export type ActorId = Brand<string, "ActorId">;
/** @deprecated Use ActorId for trusted request identity. */
export type UserId = ActorId;
export type LocationId = Brand<string, "LocationId">;
export type MembershipId = Brand<string, "MembershipId">;

export const asBusinessId = (value: string): BusinessId => value as BusinessId;
export const asActorId = (value: string): ActorId => value as ActorId;
/** @deprecated Use asActorId for trusted request identity. */
export const asUserId = (value: string): UserId => asActorId(value);
export const asLocationId = (value: string): LocationId => value as LocationId;
export const asMembershipId = (value: string): MembershipId => value as MembershipId;
