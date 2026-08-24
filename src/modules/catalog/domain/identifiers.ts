import type { Brand } from "../../../shared/primitives/identifiers";

export type ProductId = Brand<string, "ProductId">;
export type BundleId = Brand<string, "BundleId">;
export type ProductImageId = Brand<string, "ProductImageId">;

export const asProductId = (value: string): ProductId => value as ProductId;
export const asBundleId = (value: string): BundleId => value as BundleId;
export const asProductImageId = (value: string): ProductImageId => value as ProductImageId;
