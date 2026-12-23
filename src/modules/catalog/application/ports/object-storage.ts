import type { Result } from "../../../../shared/primitives/result";

declare const objectKeyBrand: unique symbol;
declare const sha256HexBrand: unique symbol;

export type ObjectKey = string & { readonly [objectKeyBrand]: "ObjectKey" };
export type Sha256Hex = string & { readonly [sha256HexBrand]: "Sha256Hex" };

export type MediaIdentifierError =
  | { readonly code: "INVALID_OBJECT_KEY" }
  | { readonly code: "INVALID_SHA256_HEX" };

export function createObjectKey(value: string): Result<ObjectKey, MediaIdentifierError> {
  const segments = value.split("/");
  if (
    value.length === 0
    || value.length > 1_024
    || !/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/u.test(value)
    || value.endsWith("/")
    || segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return { ok: false, error: { code: "INVALID_OBJECT_KEY" } };
  }

  return { ok: true, value: value as ObjectKey };
}

export function createSha256Hex(value: string): Result<Sha256Hex, MediaIdentifierError> {
  if (!/^[a-f0-9]{64}$/u.test(value)) {
    return { ok: false, error: { code: "INVALID_SHA256_HEX" } };
  }

  return { ok: true, value: value as Sha256Hex };
}

export interface PutObjectInput {
  readonly key: ObjectKey;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly sha256: Sha256Hex;
  readonly cacheControl?: string;
}

export interface StoredObjectMetadata {
  readonly key: ObjectKey;
  readonly byteLength: number;
  readonly contentType: string;
  readonly sha256: Sha256Hex;
}

export type ObjectStorageError =
  | { readonly code: "OBJECT_ALREADY_EXISTS"; readonly key: ObjectKey }
  | { readonly code: "STORAGE_UNAVAILABLE"; readonly retryable: true }
  | { readonly code: "STORAGE_REJECTED_REQUEST"; readonly retryable: false }
  | { readonly code: "READ_URL_UNAVAILABLE"; readonly retryable: boolean };

export interface ObjectStorage {
  putIfAbsent(
    input: PutObjectInput,
  ): Promise<Result<StoredObjectMetadata, ObjectStorageError>>;

  head(
    key: ObjectKey,
  ): Promise<Result<StoredObjectMetadata | null, ObjectStorageError>>;

  delete(key: ObjectKey): Promise<Result<void, ObjectStorageError>>;

  createReadUrl(
    key: ObjectKey,
    expiresInSeconds: number,
  ): Promise<Result<string, ObjectStorageError>>;
}
