import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import {
  createObjectKey,
  createSha256Hex,
  type ObjectStorage,
  type PutObjectInput,
} from "../../src/modules/catalog/application/ports/object-storage";
import type {
  NormalizedProductImage,
  ProductImageValidationError,
} from "../../src/modules/catalog/application/ports/product-image-normalizer";
import type { Result } from "../../src/shared/primitives/result";
import { SharpProductImageNormalizer } from "../../src/modules/catalog/infrastructure/media/sharp-product-image-normalizer";
import {
  CloudflareR2ObjectStorage,
  type R2CommandSender,
} from "../../src/modules/catalog/infrastructure/object-storage/cloudflare-r2-object-storage";
import { InMemoryObjectStorage } from "../../src/modules/catalog/infrastructure/object-storage/in-memory-object-storage";

const keyResult = createObjectKey(
  "business/00000000-0000-4000-8000-000000000001/catalog/products/00000000-0000-4000-8000-000000000002/images/00000000-0000-4000-8000-000000000003.webp",
);
const shaResult = createSha256Hex("a".repeat(64));
if (!keyResult.ok || !shaResult.ok) throw new Error("Invalid test media identifiers");
const objectKey = keyResult.value;
const sha256 = shaResult.value;

const input: PutObjectInput = {
  key: objectKey,
  bytes: Uint8Array.from([1, 2, 3]),
  contentType: "image/webp",
  sha256,
  cacheControl: "public, max-age=31536000, immutable",
};

async function assertObjectStorageContract(storage: ObjectStorage): Promise<void> {
  expect(await storage.head(objectKey)).toEqual({ ok: true, value: null });

  const put = await storage.putIfAbsent(input);
  expect(put).toEqual({
    ok: true,
    value: {
      key: objectKey,
      byteLength: 3,
      contentType: "image/webp",
      sha256,
    },
  });
  expect(await storage.putIfAbsent(input)).toEqual({
    ok: false,
    error: { code: "OBJECT_ALREADY_EXISTS", key: objectKey },
  });
  expect(await storage.head(objectKey)).toEqual(put);

  const readUrl = await storage.createReadUrl(objectKey, 60);
  expect(readUrl.ok).toBe(true);

  expect(await storage.delete(objectKey)).toEqual({ ok: true, value: undefined });
  expect(await storage.delete(objectKey)).toEqual({ ok: true, value: undefined });
  expect(await storage.head(objectKey)).toEqual({ ok: true, value: null });
}

describe("media identifiers", () => {
  it("rejects invalid object keys and checksums", () => {
    expect(createObjectKey("")).toEqual({
      ok: false,
      error: { code: "INVALID_OBJECT_KEY" },
    });
    expect(createObjectKey("/absolute-key")).toEqual({
      ok: false,
      error: { code: "INVALID_OBJECT_KEY" },
    });
    expect(createObjectKey("business/../other/image.webp")).toEqual({
      ok: false,
      error: { code: "INVALID_OBJECT_KEY" },
    });
    expect(createSha256Hex("ABC")).toEqual({
      ok: false,
      error: { code: "INVALID_SHA256_HEX" },
    });
  });
});

describe("InMemoryObjectStorage", () => {
  it("satisfies the provider-neutral storage contract", async () => {
    const storage = new InMemoryObjectStorage();
    await expect(assertObjectStorageContract(storage)).resolves.toBeUndefined();
  });

  it("copies incoming and outgoing bytes", async () => {
    const storage = new InMemoryObjectStorage();
    const mutableBytes = Uint8Array.from([1, 2, 3]);
    await storage.putIfAbsent({ ...input, bytes: mutableBytes });
    mutableBytes[0] = 9;

    const firstRead = storage.readBytes(objectKey);
    expect(firstRead).toEqual(Uint8Array.from([1, 2, 3]));
    mutateFirstByte(firstRead);
    expect(storage.readBytes(objectKey)).toEqual(Uint8Array.from([1, 2, 3]));
  });
});

type SentCommand = Parameters<R2CommandSender["send"]>[0];

class StubR2Client implements R2CommandSender {
  readonly commands: SentCommand[] = [];
  responses: Array<object | Error> = [];

  send(command: SentCommand): Promise<object> {
    this.commands.push(command);
    const response = this.responses.shift();
    if (response instanceof Error || (response !== undefined && "throwMe" in response)) {
      return Promise.resolve().then(() => {
        throw response;
      });
    }
    return Promise.resolve(response ?? {});
  }
}

function mutateFirstByte(bytes: Uint8Array | null): void {
  if (bytes) bytes[0] = 7;
}

function assertPutObjectCommand(command: SentCommand): PutObjectCommand {
  if (!(command instanceof PutObjectCommand)) throw new TypeError("Expected PutObjectCommand");
  return command;
}

function providerError(
  name: string,
  httpStatusCode: number,
  secretMessage = "must-not-escape",
): Error {
  const error = new Error(secretMessage);
  error.name = name;
  Object.assign(error, { $metadata: { httpStatusCode } });
  return error;
}

describe("CloudflareR2ObjectStorage", () => {
  it("accepts the standard S3 client send contract", () => {
    type IsCompatible = S3Client extends R2CommandSender ? true : false;
    const isCompatible: IsCompatible = true;
    expect(isCompatible).toBe(true);
  });

  it("uses immutable conditional writes and provider-neutral metadata", async () => {
    const client = new StubR2Client();
    const storage = new CloudflareR2ObjectStorage({
      bucket: "catalog-media",
      client,
      signReadUrl: () => Promise.resolve("https://signed.invalid/read"),
    });

    expect(await storage.putIfAbsent(input)).toMatchObject({ ok: true });
    const command = client.commands[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    const putCommand = assertPutObjectCommand(command);
    expect(putCommand.input).toMatchObject({
      Bucket: "catalog-media",
      Key: objectKey,
      Body: input.bytes,
      ContentLength: 3,
      ContentType: "image/webp",
      CacheControl: input.cacheControl,
      IfNoneMatch: "*",
      Metadata: { sha256 },
    });
  });

  it("maps precondition, missing, retryable, and rejected responses without leaking provider messages", async () => {
    const client = new StubR2Client();
    const storage = new CloudflareR2ObjectStorage({
      bucket: "catalog-media",
      client,
      signReadUrl: () => Promise.resolve("https://signed.invalid/read"),
    });

    client.responses.push(providerError("PreconditionFailed", 412));
    expect(await storage.putIfAbsent(input)).toEqual({
      ok: false,
      error: { code: "OBJECT_ALREADY_EXISTS", key: objectKey },
    });

    client.responses.push(providerError("NoSuchKey", 404));
    expect(await storage.head(objectKey)).toEqual({ ok: true, value: null });

    client.responses.push(providerError("ServiceUnavailable", 503));
    const unavailable = await storage.head(objectKey);
    expect(unavailable).toEqual({
      ok: false,
      error: { code: "STORAGE_UNAVAILABLE", retryable: true },
    });
    expect(JSON.stringify(unavailable)).not.toContain("must-not-escape");

    client.responses.push(providerError("AccessDenied", 403));
    expect(await storage.delete(objectKey)).toEqual({
      ok: false,
      error: { code: "STORAGE_REJECTED_REQUEST", retryable: false },
    });
  });

  it("reads uploaded metadata and treats deletion of missing objects as success", async () => {
    const client = new StubR2Client();
    const storage = new CloudflareR2ObjectStorage({
      bucket: "catalog-media",
      client,
      signReadUrl: () => Promise.resolve("https://signed.invalid/read"),
    });
    client.responses.push({
      ContentLength: 3,
      ContentType: "image/webp",
      Metadata: { sha256 },
    });
    expect(await storage.head(objectKey)).toEqual({
      ok: true,
      value: { key: objectKey, byteLength: 3, contentType: "image/webp", sha256 },
    });
    expect(client.commands[0]).toBeInstanceOf(HeadObjectCommand);

    client.responses.push(providerError("NoSuchKey", 404));
    expect(await storage.delete(objectKey)).toEqual({ ok: true, value: undefined });
    expect(client.commands[1]).toBeInstanceOf(DeleteObjectCommand);
  });

  it("creates an injected short-lived read URL without persisting it", async () => {
    const client = new StubR2Client();
    let capturedCommand: GetObjectCommand | undefined;
    let capturedExpiry: number | undefined;
    const storage = new CloudflareR2ObjectStorage({
      bucket: "catalog-media",
      client,
      signReadUrl: (_client, command, expiry) => {
        capturedCommand = command;
        capturedExpiry = expiry;
        return Promise.resolve("https://signed.invalid/read?signature=not-logged");
      },
    });

    expect(await storage.createReadUrl(objectKey, 90)).toEqual({
      ok: true,
      value: "https://signed.invalid/read?signature=not-logged",
    });
    expect(capturedCommand?.input).toEqual({ Bucket: "catalog-media", Key: objectKey });
    expect(capturedExpiry).toBe(90);
    expect(await storage.createReadUrl(objectKey, 0)).toEqual({
      ok: false,
      error: { code: "READ_URL_UNAVAILABLE", retryable: false },
    });
    expect(await storage.createReadUrl(objectKey, 604_801)).toEqual({
      ok: false,
      error: { code: "READ_URL_UNAVAILABLE", retryable: false },
    });
  });

  it("maps signing failures without returning signed URLs or provider messages", async () => {
    const client = new StubR2Client();
    const storage = new CloudflareR2ObjectStorage({
      bucket: "catalog-media",
      client,
      signReadUrl: () => Promise.resolve().then(() => {
        throw providerError("ServiceUnavailable", 503, "signed-secret-must-not-escape");
      }),
    });

    const result = await storage.createReadUrl(objectKey, 60);
    expect(result).toEqual({
      ok: false,
      error: { code: "READ_URL_UNAVAILABLE", retryable: true },
    });
    expect(JSON.stringify(result)).not.toContain("signed-secret-must-not-escape");
  });
});

function makeImage(
  format: "jpeg" | "png" | "webp",
  width = 12,
  height = 8,
): Promise<Buffer> {
  const pipeline = sharp({
    create: { width, height, channels: 4, background: { r: 220, g: 40, b: 30, alpha: 1 } },
  });
  return pipeline[format]().toBuffer();
}

function assertNormalized(result: Result<NormalizedProductImage, ProductImageValidationError>): NormalizedProductImage {
  if (!result.ok) throw new Error("Expected normalized product image");
  return result.value;
}

function makeAnimatedWebp(): Promise<Buffer> {
  const red = Buffer.alloc(2 * 2 * 4);
  const blue = Buffer.alloc(2 * 2 * 4);
  for (let index = 0; index < 4; index += 1) {
    red[index * 4] = 255;
    red[index * 4 + 3] = 255;
    blue[index * 4 + 2] = 255;
    blue[index * 4 + 3] = 255;
  }
  return sharp(Buffer.concat([red, blue]), {
    raw: { width: 2, height: 4, channels: 4, pageHeight: 2 },
  })
    .webp({ loop: 0, delay: [100, 100] })
    .toBuffer();
}

describe("SharpProductImageNormalizer", () => {
  it.each([
    ["jpeg", "image/jpeg"],
    ["png", "image/png"],
    ["webp", "image/webp"],
  ] as const)("accepts %s input, sniffs it, and emits a hashed WebP", async (format, contentType) => {
    const normalizer = new SharpProductImageNormalizer();
    const result = await normalizer.normalize({
      bytes: await makeImage(format),
      declaredContentType: contentType,
    });

    expect(result.ok).toBe(true);
    const normalized = assertNormalized(result);
    expect(normalized.contentType).toBe("image/webp");
    expect(normalized.width).toBe(12);
    expect(normalized.height).toBe(8);
    expect(normalized.byteLength).toBe(normalized.bytes.byteLength);
    expect(normalized.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect((await sharp(normalized.bytes).metadata()).format).toBe("webp");
  });

  it("applies orientation, caps dimensions, and strips metadata", async () => {
    const orientedJpeg = await sharp({
      create: {
        width: 2_400,
        height: 1_200,
        channels: 3,
        background: { r: 20, g: 80, b: 180 },
      },
    })
      .withMetadata({ orientation: 6, exif: { IFD0: { Artist: "must-be-removed" } } })
      .jpeg()
      .toBuffer();
    const result = await new SharpProductImageNormalizer().normalize({
      bytes: orientedJpeg,
      declaredContentType: "image/jpeg",
    });

    expect(result.ok).toBe(true);
    const normalized = assertNormalized(result);
    expect(normalized.width).toBe(1_000);
    expect(normalized.height).toBe(2_000);
    const metadata = await sharp(normalized.bytes).metadata();
    expect(metadata.orientation).toBeUndefined();
    expect(metadata.exif).toBeUndefined();
  });

  it("rejects MIME mismatches, SVG, animation, corrupt bytes, excessive size, and excessive dimensions", async () => {
    const normalizer = new SharpProductImageNormalizer();

    const mismatch = await normalizer.normalize({
      bytes: await makeImage("png", 2, 2),
      declaredContentType: "image/jpeg",
    });
    expect(mismatch).toEqual({ ok: false, error: { code: "CONTENT_TYPE_MISMATCH" } });

    const svg = await normalizer.normalize({
      bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
      declaredContentType: null,
    });
    expect(svg).toEqual({ ok: false, error: { code: "UNSUPPORTED_FORMAT" } });

    const animated = await normalizer.normalize({
      bytes: await makeAnimatedWebp(),
      declaredContentType: "image/webp",
    });
    expect(animated).toEqual({ ok: false, error: { code: "ANIMATED_IMAGE" } });

    const corrupt = await normalizer.normalize({
      bytes: Uint8Array.from([1, 2, 3, 4]),
      declaredContentType: null,
    });
    expect(corrupt).toEqual({ ok: false, error: { code: "CORRUPT_IMAGE" } });

    const tooLarge = await new SharpProductImageNormalizer({ maximumInputBytes: 128 }).normalize({
      bytes: new Uint8Array(129),
      declaredContentType: null,
    });
    expect(tooLarge).toEqual({
      ok: false,
      error: { code: "PAYLOAD_TOO_LARGE", maximumBytes: 128 },
    });

    const tooWide = await new SharpProductImageNormalizer().normalize({
      bytes: await makeImage("png", 4_097, 1),
      declaredContentType: "image/png",
    });
    expect(tooWide).toEqual({
      ok: false,
      error: { code: "DIMENSIONS_TOO_LARGE", maximumDimension: 4_096 },
    });
  });

  it("keeps WebP quality configurable as an implementation default", async () => {
    expect(() => new SharpProductImageNormalizer({ webpQuality: 0 })).toThrow(TypeError);
    const inputBytes = await makeImage("jpeg", 20, 20);
    const result = await new SharpProductImageNormalizer({ webpQuality: 75 }).normalize({
      bytes: inputBytes,
      declaredContentType: "image/jpeg",
    });
    expect(result.ok).toBe(true);
  });

  it("allows stricter normalization limits but never relaxes DG-001 maxima", () => {
    expect(() => new SharpProductImageNormalizer({ maximumInputBytes: 10 * 1_024 * 1_024 })).not.toThrow();
    expect(() => new SharpProductImageNormalizer({ maximumInputDimension: 4_096 })).not.toThrow();
    expect(() => new SharpProductImageNormalizer({ maximumOutputDimension: 2_000 })).not.toThrow();
    expect(() => new SharpProductImageNormalizer({ maximumInputBytes: 10 * 1_024 * 1_024 + 1 })).toThrow(TypeError);
    expect(() => new SharpProductImageNormalizer({ maximumInputDimension: 4_097 })).toThrow(TypeError);
    expect(() => new SharpProductImageNormalizer({ maximumOutputDimension: 2_001 })).toThrow(TypeError);
  });
});
