import type {
  ObjectKey,
  ObjectStorage,
  ObjectStorageError,
  PutObjectInput,
  StoredObjectMetadata,
} from "../../application/ports/object-storage";
import type { Result } from "../../../../shared/primitives/result";

interface MemoryObject {
  readonly bytes: Uint8Array;
  readonly metadata: StoredObjectMetadata;
}

export class InMemoryObjectStorage implements ObjectStorage {
  private readonly objects = new Map<ObjectKey, MemoryObject>();

  async putIfAbsent(
    input: PutObjectInput,
  ): Promise<Result<StoredObjectMetadata, ObjectStorageError>> {
    if (this.objects.has(input.key)) {
      return { ok: false, error: { code: "OBJECT_ALREADY_EXISTS", key: input.key } };
    }

    const metadata: StoredObjectMetadata = {
      key: input.key,
      byteLength: input.bytes.byteLength,
      contentType: input.contentType,
      sha256: input.sha256,
    };
    this.objects.set(input.key, {
      bytes: Uint8Array.from(input.bytes),
      metadata,
    });

    return { ok: true, value: metadata };
  }

  async head(
    key: ObjectKey,
  ): Promise<Result<StoredObjectMetadata | null, ObjectStorageError>> {
    return { ok: true, value: this.objects.get(key)?.metadata ?? null };
  }

  async delete(key: ObjectKey): Promise<Result<void, ObjectStorageError>> {
    this.objects.delete(key);
    return { ok: true, value: undefined };
  }

  async createReadUrl(
    key: ObjectKey,
    expiresInSeconds: number,
  ): Promise<Result<string, ObjectStorageError>> {
    if (!this.objects.has(key) || !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0 || expiresInSeconds > 604_800) {
      return { ok: false, error: { code: "READ_URL_UNAVAILABLE", retryable: false } };
    }

    return {
      ok: true,
      value: `memory://object/${encodeURIComponent(key)}?expiresIn=${expiresInSeconds}`,
    };
  }

  readBytes(key: ObjectKey): Uint8Array | null {
    const stored = this.objects.get(key);
    return stored ? Uint8Array.from(stored.bytes) : null;
  }
}
