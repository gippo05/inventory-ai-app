import { describe, expect, it } from "vitest";

import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";
import {
  ProductImageCompensationError,
  ProductImageNormalizationError,
  ProductImagePersistenceError,
  UploadProductImage,
  UploadProductImageError,
  asProductId,
  asProductImageId,
  createObjectKey,
  createSha256Hex,
  type ObjectKey,
  type ObjectStorage,
  type ProductImageRepository,
  type StoredObjectMetadata,
} from "../../src/modules/catalog";

const actorId = asActorId("11111111-1111-1111-1111-111111111111");
const businessId = asBusinessId("22222222-2222-2222-2222-222222222222");
const productId = asProductId("33333333-3333-3333-3333-333333333333");
const imageId = asProductImageId("44444444-4444-4444-4444-444444444444");
const executionContext: ExecutionContext = {
  actorId,
  businessId,
  locationId: asLocationId("55555555-5555-5555-5555-555555555555"),
  membershipId: asMembershipId("66666666-6666-6666-6666-666666666666"),
  role: "OWNER",
};
const sha = createSha256Hex("a".repeat(64));
if (!sha.ok) throw new Error("test SHA invalid");
const shaValue = sha.value;

function objectKey(value: string): ObjectKey {
  const result = createObjectKey(value);
  if (!result.ok) throw new Error("test object key invalid");
  return result.value;
}

function transaction(): TransactionContext {
  const tx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, work) => work(tx) };
  return tx;
}

class RecordingTransactions implements TransactionManager {
  readonly events: string[];
  constructor(events: string[]) { this.events = events; }
  withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> { return work(transaction()); }
  async withinActorTransaction<T>(_actor: typeof actorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
    this.events.push("transaction:start");
    try { return await work(transaction()); } finally { this.events.push("transaction:end"); }
  }
}

function storage(events: string[], deleteSucceeds = true): ObjectStorage {
  const objects = new Map<ObjectKey, StoredObjectMetadata>();
  return {
    putIfAbsent(input) {
      events.push("storage:put");
      const value = { key: input.key, contentType: input.contentType, byteLength: input.bytes.byteLength, sha256: input.sha256 };
      objects.set(input.key, value);
      return Promise.resolve({ ok: true, value });
    },
    head(key) { return Promise.resolve({ ok: true, value: objects.get(key) ?? null }); },
    delete(key) {
      events.push("storage:delete");
      if (!deleteSucceeds) return Promise.resolve({ ok: false, error: { code: "STORAGE_UNAVAILABLE", retryable: true } });
      objects.delete(key);
      return Promise.resolve({ ok: true, value: undefined });
    },
    createReadUrl() { return Promise.resolve({ ok: true, value: "https://example.test/read" }); },
  };
}

function repository(
  events: string[],
  existing = 0,
  failInsert = false,
  lockSucceeds = true,
): ProductImageRepository {
  const images = Array.from({ length: existing }, (_, index) => ({
    id: asProductImageId(`00000000-0000-0000-0000-${index.toString().padStart(12, "0")}`),
    productId,
    objectKey: objectKey(`existing/${index}`),
    sortOrder: index,
    isPrimary: index === 0,
  }));
  return {
    lockProduct() { events.push("db:lock"); return Promise.resolve(lockSucceeds); },
    listImages() { events.push("db:list"); return Promise.resolve(images); },
    clearPrimary() { events.push("db:clear-primary"); return Promise.resolve(); },
    insertImage(input) {
      events.push("db:insert");
      if (failInsert) return Promise.reject(new Error("persistence failed"));
      return Promise.resolve(input);
    },
  };
}

function useCase(
  events: string[],
  repo: ProductImageRepository,
  deleteSucceeds = true,
  context: ExecutionContext | null = executionContext,
): UploadProductImage {
  return new UploadProductImage(
    { getExecutionContext: () => Promise.resolve(context) },
    { normalize: () => {
      events.push("normalize");
      return Promise.resolve({ ok: true, value: { bytes: new Uint8Array([1, 2]), contentType: "image/webp", width: 2, height: 1, byteLength: 2, sha256: shaValue } });
    } },
    storage(events, deleteSucceeds),
    new RecordingTransactions(events),
    { forTransaction: () => repo },
    { next: () => imageId },
  );
}

describe("UploadProductImage", () => {
  it("checks trusted authority, then normalizes and uploads before the short Product-locked transaction", async () => {
    const events: string[] = [];
    const result = await useCase(events, repository(events)).execute({ businessId, productId, image: { bytes: new Uint8Array([1]), declaredContentType: "image/png" } });
    expect(result.image).toMatchObject({ productId, sortOrder: 0, isPrimary: true });
    expect(events).toEqual([
      "normalize", "storage:put",
      "transaction:start", "db:lock", "db:list", "db:insert", "transaction:end",
    ]);
  });

  it("rechecks the eight-image invariant under the Product lock and compensates the upload", async () => {
    const events: string[] = [];
    await expect(useCase(events, repository(events, 8)).execute({ businessId, productId, image: { bytes: new Uint8Array([1]), declaredContentType: "image/png" } }))
      .rejects.toMatchObject({ code: "IMAGE_LIMIT_REACHED" });
    expect(events).toEqual([
      "normalize", "storage:put",
      "transaction:start", "db:lock", "db:list", "transaction:end", "storage:delete",
    ]);
  });

  it("surfaces cleanup failure separately after a persistence failure", async () => {
    const events: string[] = [];
    await expect(useCase(events, repository(events, 0, true), false).execute({ businessId, productId, image: { bytes: new Uint8Array([1]), declaredContentType: "image/png" } }))
      .rejects.toBeInstanceOf(ProductImageCompensationError);
  });

  it("redacts an unknown persistence failure after compensating the object", async () => {
    const events: string[] = [];
    await expect(useCase(events, repository(events, 0, true)).execute({ businessId, productId, image: { bytes: new Uint8Array([1]), declaredContentType: "image/png" } }))
      .rejects.toEqual(new ProductImagePersistenceError("PERSISTENCE_FAILED"));
    expect(events.at(-1)).toBe("storage:delete");
  });

  it("fails before normalization, storage, and transactions when unauthenticated", async () => {
    const events: string[] = [];
    const denied = new UploadProductImage(
      { getExecutionContext: () => Promise.resolve(null) },
      { normalize: () => Promise.reject(new Error("must not run")) },
      storage(events),
      new RecordingTransactions(events),
      { forTransaction: () => repository(events) },
      { next: () => imageId },
    );
    await expect(denied.execute({ businessId, productId, image: { bytes: new Uint8Array(), declaredContentType: null } }))
      .rejects.toBeInstanceOf(UploadProductImageError);
    expect(events).toEqual([]);
  });

  it("preserves the provider-neutral normalization error code", async () => {
    const events: string[] = [];
    const rejected = new UploadProductImage(
      { getExecutionContext: () => Promise.resolve(executionContext) },
      { normalize: () => Promise.resolve({ ok: false, error: { code: "ANIMATED_IMAGE" } }) },
      storage(events),
      new RecordingTransactions(events),
      { forTransaction: () => repository(events) },
      { next: () => imageId },
    );
    await expect(rejected.execute({ businessId, productId, image: { bytes: new Uint8Array(), declaredContentType: "image/webp" } }))
      .rejects.toEqual(new ProductImageNormalizationError({ code: "ANIMATED_IMAGE" }));
    expect(events).toEqual([]);
  });

  it("denies an unauthorized actor before normalization or storage", async () => {
    const events: string[] = [];
    await expect(useCase(events, repository(events), true, { ...executionContext, role: "CASHIER" }).execute({
      businessId,
      productId,
      image: { bytes: new Uint8Array([1]), declaredContentType: "image/png" },
    })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(events).toEqual([]);
  });

  it("compensates when the Product becomes unavailable after preflight", async () => {
    const events: string[] = [];
    await expect(useCase(events, repository(events, 0, false, false)).execute({
      businessId,
      productId,
      image: { bytes: new Uint8Array([1]), declaredContentType: "image/png" },
    })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(events).toContain("storage:delete");
  });
});
