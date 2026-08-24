import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { BusinessId } from "../../../../shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import type { ObjectKey, ObjectStorage, ObjectStorageError, Sha256Hex } from "../ports/object-storage";
import { createObjectKey } from "../ports/object-storage";
import type { ProductImageNormalizer, ProductImageValidationError, RawProductImage } from "../ports/product-image-normalizer";
import type { ProductId, ProductImageId } from "../../domain/identifiers";

export interface PersistedProductImage {
  readonly id: ProductImageId;
  readonly productId: ProductId;
  readonly objectKey: ObjectKey;
  readonly sortOrder: number;
  readonly isPrimary: boolean;
}

export interface InsertProductImageInput extends PersistedProductImage {
  readonly businessId: BusinessId;
  readonly contentType: "image/webp";
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly sha256: Sha256Hex;
}

export interface ProductImageRepository {
  /** Locks the Product only when the transaction-local actor still has
   * OWNER/MANAGER Catalog mutation authority for its Business. */
  lockProduct(businessId: BusinessId, productId: ProductId): Promise<boolean>;
  listImages(productId: ProductId): Promise<readonly PersistedProductImage[]>;
  clearPrimary(productId: ProductId): Promise<void>;
  insertImage(input: InsertProductImageInput): Promise<PersistedProductImage>;
}

export interface ProductImageRepositoryFactory {
  forTransaction(context: TransactionContext): ProductImageRepository;
}

export interface ProductImageIdGenerator {
  next(): ProductImageId;
}

/** Supplies the trusted context already resolved from request-bound Supabase
 * Auth and authoritative Organization records. Request/body values must never
 * implement this port. */
export interface ProductImageExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export interface UploadProductImageCommand {
  readonly businessId: BusinessId;
  readonly productId: ProductId;
  readonly image: RawProductImage;
  readonly makePrimary?: boolean;
}

export interface UploadProductImageResult {
  readonly image: PersistedProductImage;
}

export type UploadProductImageErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "INVALID_OBJECT_KEY"
  | "PRODUCT_NOT_FOUND"
  | "IMAGE_LIMIT_REACHED"
  | "IMAGE_COLLECTION_INVALID";

export class UploadProductImageError extends Error {
  constructor(readonly code: UploadProductImageErrorCode) {
    super(`Product image upload failed: ${code}`);
    this.name = "UploadProductImageError";
  }
}

export class ProductImageNormalizationError extends Error {
  constructor(readonly validationError: ProductImageValidationError) {
    super(`Product image normalization rejected: ${validationError.code}`);
    this.name = "ProductImageNormalizationError";
  }
}

export class ProductImageStorageError extends Error {
  constructor(
    readonly operation: "PUT" | "DELETE",
    readonly storageError: ObjectStorageError,
  ) {
    super(`Product image storage operation failed: ${operation}/${storageError.code}`);
    this.name = "ProductImageStorageError";
  }
}

export class ProductImageCompensationError extends Error {
  constructor(
    readonly objectKey: ObjectKey,
    readonly persistenceCode: ProductImagePersistenceErrorCode | UploadProductImageErrorCode,
    readonly cleanupError: ObjectStorageError,
  ) {
    super("Product image persistence failed and uploaded-object cleanup also failed");
    this.name = "ProductImageCompensationError";
  }
}

export type ProductImagePersistenceErrorCode = "PERSISTENCE_FAILED";

export class ProductImagePersistenceError extends Error {
  constructor(readonly code: ProductImagePersistenceErrorCode) {
    super(`Product image persistence operation failed: ${code}`);
    this.name = "ProductImagePersistenceError";
  }
}

export class UploadProductImage {
  constructor(
    private readonly executionContexts: ProductImageExecutionContextProvider,
    private readonly normalizer: ProductImageNormalizer,
    private readonly storage: ObjectStorage,
    private readonly transactions: TransactionManager,
    private readonly repositories: ProductImageRepositoryFactory,
    private readonly ids: ProductImageIdGenerator,
  ) {}

  async execute(command: UploadProductImageCommand): Promise<UploadProductImageResult> {
    const executionContext = await this.executionContexts.getExecutionContext();
    if (!executionContext) throw new UploadProductImageError("UNAUTHENTICATED");
    if (
      executionContext.businessId !== command.businessId
      || !hasCapability(executionContext.role, Capability.MANAGE_CATALOG)
    ) {
      throw new UploadProductImageError("NOT_AUTHORIZED");
    }
    const actorId = executionContext.actorId;

    // Deliberately outside the PostgreSQL transaction: decoding and resizing
    // can be CPU-heavy and must never extend a Product row lock.
    const normalized = await this.normalizer.normalize(command.image);
    if (!normalized.ok) throw new ProductImageNormalizationError(normalized.error);

    const imageId = this.ids.next();
    const keyResult = createObjectKey(
      `business/${command.businessId}/catalog/products/${command.productId}/images/${imageId}.webp`,
    );
    if (!keyResult.ok) throw new UploadProductImageError("INVALID_OBJECT_KEY");
    const objectKey = keyResult.value;

    // Deliberately before the PostgreSQL transaction. The immutable key and
    // put-if-absent contract make a failed DB mutation compensatable.
    const stored = await this.storage.putIfAbsent({
      key: objectKey,
      bytes: normalized.value.bytes,
      contentType: normalized.value.contentType,
      sha256: normalized.value.sha256,
      cacheControl: "public, max-age=31536000, immutable",
    });
    if (!stored.ok) throw new ProductImageStorageError("PUT", stored.error);

    try {
      const image = await this.transactions.withinActorTransaction(actorId, async (transaction) => {
        const repository = this.repositories.forTransaction(transaction);
        if (!await repository.lockProduct(command.businessId, command.productId)) {
          throw new UploadProductImageError("NOT_AUTHORIZED");
        }

        const current = [...await repository.listImages(command.productId)].sort((left, right) => left.sortOrder - right.sortOrder);
        if (current.length >= 8) throw new UploadProductImageError("IMAGE_LIMIT_REACHED");
        validateCollection(current);

        const makePrimary = current.length === 0 || command.makePrimary === true;
        if (makePrimary && current.length > 0) await repository.clearPrimary(command.productId);

        return repository.insertImage({
          id: imageId,
          businessId: command.businessId,
          productId: command.productId,
          objectKey,
          contentType: normalized.value.contentType,
          byteLength: normalized.value.byteLength,
          width: normalized.value.width,
          height: normalized.value.height,
          sha256: normalized.value.sha256,
          sortOrder: current.length,
          isPrimary: makePrimary,
        });
      });
      return { image };
    } catch (error) {
      const persistenceError = error instanceof UploadProductImageError
        ? error
        : new ProductImagePersistenceError("PERSISTENCE_FAILED");
      const cleanup = await this.storage.delete(objectKey);
      if (!cleanup.ok) throw new ProductImageCompensationError(objectKey, persistenceError.code, cleanup.error);
      throw persistenceError;
    }
  }
}

function validateCollection(images: readonly PersistedProductImage[]): void {
  if (images.length === 0) return;
  if (images.filter((image) => image.isPrimary).length !== 1) {
    throw new UploadProductImageError("IMAGE_COLLECTION_INVALID");
  }
  if (images.some((image, index) => image.sortOrder !== index)) {
    throw new UploadProductImageError("IMAGE_COLLECTION_INVALID");
  }
}
