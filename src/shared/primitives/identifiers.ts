export type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type BusinessId = Brand<string, "BusinessId">;
export type UserId = Brand<string, "UserId">;
export type LocationId = Brand<string, "LocationId">;

export const asBusinessId = (value: string): BusinessId => value as BusinessId;
export const asUserId = (value: string): UserId => value as UserId;
export const asLocationId = (value: string): LocationId => value as LocationId;
