export {
  asBundleId,
  asProductId,
  asProductImageId,
  type BundleId,
  type ProductId,
  type ProductImageId,
} from "./domain/identifiers";
export {
  calculateBundleAvailability,
  type BundleAvailabilityError,
  type BundleComponentRequirement,
  type ComponentAvailability,
} from "./domain/bundle-availability";
export {
  ProductImageCompensationError,
  ProductImageNormalizationError,
  ProductImagePersistenceError,
  ProductImageStorageError,
  UploadProductImage,
  UploadProductImageError,
  type InsertProductImageInput,
  type PersistedProductImage,
  type ProductImageIdGenerator,
  type ProductImageExecutionContextProvider,
  type ProductImageRepository,
  type ProductImageRepositoryFactory,
  type UploadProductImageCommand,
  type UploadProductImageResult,
} from "./application/commands/upload-product-image";
export {
  createObjectKey,
  createSha256Hex,
  type ObjectKey,
  type ObjectStorage,
  type ObjectStorageError,
  type PutObjectInput,
  type Sha256Hex,
  type StoredObjectMetadata,
} from "./application/ports/object-storage";
export {
  type NormalizedProductImage,
  type ProductImageNormalizer,
  type ProductImageValidationError,
  type RawProductImage,
} from "./application/ports/product-image-normalizer";
export {
  DrizzleProductImageRepository,
  DrizzleProductImageRepositoryFactory,
} from "./infrastructure/drizzle-product-image-repository";
export { CryptoProductImageIdGenerator } from "./infrastructure/crypto-product-image-id-generator";
export { SharpProductImageNormalizer } from "./infrastructure/media/sharp-product-image-normalizer";
export { InMemoryObjectStorage } from "./infrastructure/object-storage/in-memory-object-storage";
export { CloudflareR2ObjectStorage } from "./infrastructure/object-storage/cloudflare-r2-object-storage";
export {
  CatalogApplicationError,
  CatalogCommandService,
  CatalogQueryService,
  CatalogRepositoryError,
  TransactionBoundCatalogCommerceReaderFactory,
  type BundleComponentView,
  type BundleView,
  type CatalogCommerceBundleTarget,
  type CatalogCommercePriceResolution,
  type CatalogCommercePriceTier,
  type CatalogCommerceProductTarget,
  type CatalogCommerceReader,
  type CatalogCommerceReaderFactory,
  type CatalogCommerceTarget,
  type CatalogApplicationErrorCode,
  type CatalogExecutionContextProvider,
  type CatalogItemStatus,
  type CatalogPriceHistoryEntry,
  type CatalogPriceKind,
  type CatalogRepository,
  type CatalogRepositoryErrorCode,
  type CatalogRepositoryFactory,
  type CreateBundleCommand,
  type CreateProductCommand,
  type PriceHistoryTarget,
  type ProductImageView,
  type ProductView,
  type UpdateBundleCommand,
  type UpdateProductCommand,
} from "./application/catalog-operations";
export {
  DrizzleCatalogRepository,
  DrizzleCatalogRepositoryFactory,
} from "./infrastructure/drizzle-catalog-repository";
export {
  createCatalogRequestRuntime,
  createCatalogRequestRuntimeFromSession,
  type CatalogRequestRuntime,
  type CatalogRequestSelection,
} from "./infrastructure/catalog-request-runtime";
