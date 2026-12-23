import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import {
  createSha256Hex,
  type ObjectKey,
  type ObjectStorage,
  type ObjectStorageError,
  type PutObjectInput,
  type StoredObjectMetadata,
} from "../../application/ports/object-storage";
import type { Result } from "../../../../shared/primitives/result";

type R2ObjectCommand = PutObjectCommand | HeadObjectCommand | DeleteObjectCommand;

export interface R2CommandSender {
  send(command: R2ObjectCommand): Promise<unknown>;
}

export type R2ReadUrlSigner = (
  client: R2CommandSender,
  command: GetObjectCommand,
  expiresInSeconds: number,
) => Promise<string>;

export interface CloudflareR2ObjectStorageOptions {
  readonly bucket: string;
  readonly client: R2CommandSender;
  readonly signReadUrl?: R2ReadUrlSigner;
}

function errorName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("name" in value)) return undefined;
  return typeof value.name === "string" ? value.name : undefined;
}

function statusCode(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || !("$metadata" in value)) return undefined;
  const metadata = value.$metadata;
  if (typeof metadata !== "object" || metadata === null || !("httpStatusCode" in metadata)) {
    return undefined;
  }
  return typeof metadata.httpStatusCode === "number" ? metadata.httpStatusCode : undefined;
}

function isMissing(value: unknown): boolean {
  return statusCode(value) === 404 || ["NoSuchKey", "NotFound"].includes(errorName(value) ?? "");
}

function isAlreadyPresent(value: unknown): boolean {
  return statusCode(value) === 412 || errorName(value) === "PreconditionFailed";
}

function isUnavailable(value: unknown): boolean {
  const status = statusCode(value);
  return (
    status === 408 ||
    status === 429 ||
    (status !== undefined && status >= 500) ||
    [
      "AbortError",
      "InternalError",
      "RequestTimeout",
      "ServiceUnavailable",
      "SlowDown",
      "Throttling",
      "TimeoutError",
    ].includes(errorName(value) ?? "")
  );
}

function storageFailure(value: unknown): ObjectStorageError {
  if (isUnavailable(value)) {
    return { code: "STORAGE_UNAVAILABLE", retryable: true };
  }
  return { code: "STORAGE_REJECTED_REQUEST", retryable: false };
}

const defaultReadUrlSigner: R2ReadUrlSigner = (
  client,
  command,
  expiresInSeconds,
) => getSignedUrl(client as S3Client, command, { expiresIn: expiresInSeconds });

export class CloudflareR2ObjectStorage implements ObjectStorage {
  private readonly bucket: string;
  private readonly client: R2CommandSender;
  private readonly signReadUrl: R2ReadUrlSigner;

  constructor(options: CloudflareR2ObjectStorageOptions) {
    if (options.bucket.trim().length === 0) {
      throw new TypeError("R2 bucket is required");
    }
    this.bucket = options.bucket;
    this.client = options.client;
    this.signReadUrl = options.signReadUrl ?? defaultReadUrlSigner;
  }

  async putIfAbsent(
    input: PutObjectInput,
  ): Promise<Result<StoredObjectMetadata, ObjectStorageError>> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          Body: input.bytes,
          ContentLength: input.bytes.byteLength,
          ContentType: input.contentType,
          CacheControl: input.cacheControl,
          IfNoneMatch: "*",
          Metadata: { sha256: input.sha256 },
        }),
      );

      return {
        ok: true,
        value: {
          key: input.key,
          byteLength: input.bytes.byteLength,
          contentType: input.contentType,
          sha256: input.sha256,
        },
      };
    } catch (cause) {
      if (isAlreadyPresent(cause)) {
        return { ok: false, error: { code: "OBJECT_ALREADY_EXISTS", key: input.key } };
      }
      return { ok: false, error: storageFailure(cause) };
    }
  }

  async head(
    key: ObjectKey,
  ): Promise<Result<StoredObjectMetadata | null, ObjectStorageError>> {
    try {
      const output = (await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      )) as HeadObjectCommandOutput;
      const sha256 = output.Metadata?.sha256;
      const digest = sha256 === undefined ? undefined : createSha256Hex(sha256);

      if (
        output.ContentLength === undefined ||
        output.ContentType === undefined ||
        digest === undefined ||
        !digest.ok
      ) {
        return {
          ok: false,
          error: { code: "STORAGE_REJECTED_REQUEST", retryable: false },
        };
      }

      return {
        ok: true,
        value: {
          key,
          byteLength: output.ContentLength,
          contentType: output.ContentType,
          sha256: digest.value,
        },
      };
    } catch (cause) {
      if (isMissing(cause)) return { ok: true, value: null };
      return { ok: false, error: storageFailure(cause) };
    }
  }

  async delete(key: ObjectKey): Promise<Result<void, ObjectStorageError>> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      return { ok: true, value: undefined };
    } catch (cause) {
      if (isMissing(cause)) return { ok: true, value: undefined };
      return { ok: false, error: storageFailure(cause) };
    }
  }

  async createReadUrl(
    key: ObjectKey,
    expiresInSeconds: number,
  ): Promise<Result<string, ObjectStorageError>> {
    if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0 || expiresInSeconds > 604_800) {
      return {
        ok: false,
        error: { code: "READ_URL_UNAVAILABLE", retryable: false },
      };
    }

    try {
      const url = await this.signReadUrl(
        this.client,
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        expiresInSeconds,
      );
      return { ok: true, value: url };
    } catch (cause) {
      return {
        ok: false,
        error: { code: "READ_URL_UNAVAILABLE", retryable: isUnavailable(cause) },
      };
    }
  }
}
